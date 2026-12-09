'use strict';

// fx-harness worker -- JSON-RPC over stdio (CommonJS, node: built-ins only).
// stdout carries JSON-RPC lines only; logs go to stderr.
// Methods: detect / probeModels / usage / accountStatus / echo.
//
// fx is a native binary, so unlike JS-based CLIs this worker needs no system
// Node to run it: it spawns the fx binary directly for `--version`,
// `status --json`, `usage --json`, and ACP model probing (`fx acp`).
//
// IMPORTANT: Cindy loads entries via require() from its bootstrap, so
// `require.main === module` is FALSE here. The server must start
// unconditionally on load — do not guard it.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const {
  DEFAULT_MODES,
  clampText,
  locateFx,
  parseJsonObject,
  mapStatusToAccount,
  mapStatusToDetectAccount,
  parseSessionNewResult,
  mapUsageSnapshot,
  attachModelEfforts,
} = require('./worker-lib.cjs');

const FIND_TIMEOUT_MS = 10000;
const VERSION_TIMEOUT_MS = 10000;
const STATUS_TIMEOUT_MS = 15000;
const USAGE_TIMEOUT_MS = 20000;
const PROBE_TIMEOUT_MS = 30000;
const PROBE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

let activeProbeChild = null;
let activeProbeCwd = null;

function log(...args) {
  const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  try { process.stderr.write('[fx-harness] ' + line + '\n'); } catch {}
}

function messageOf(e) {
  return String((e && e.message) || e);
}

// ---- Running fx one-shot commands ----

// Environment for detection/metadata commands. Background self-upgrade is
// disabled so a status check never mutates the installation; an accountDir
// override is applied by the caller via `extra`.
function childEnv(extra) {
  return Object.assign({}, process.env, { FX_AUTO_UPGRADE: '0' }, extra || {});
}

function envForAccountDir(accountDir) {
  const dir = typeof accountDir === 'string' ? accountDir.trim() : '';
  return dir ? childEnv({ FX_HOME: dir }) : childEnv();
}

// Spawn a command, capture stdout (bounded), resolve { code, stdout, stderr }
// or null on spawn error / timeout. Never rejects.
function runCapture(cmd, args, opts) {
  const options = opts || {};
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      log('spawn failed:', cmd, messageOf(e));
      resolve(null);
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(null);
    }, options.timeoutMs || FIND_TIMEOUT_MS);
    child.stdout.on('data', (d) => {
      stdout += String(d);
      if (stdout.length > MAX_OUTPUT_BYTES) {
        try { child.kill(); } catch {}
        finish(null);
      }
    });
    child.stderr.on('data', (d) => { stderr = (stderr + String(d)).slice(-4000); });
    child.on('error', (e) => {
      log('process error:', cmd, messageOf(e));
      finish(null);
    });
    child.on('close', (code) => finish({ code, stdout, stderr }));
  });
}

async function runFxVersion(fxPath, env) {
  const res = await runCapture(fxPath, ['--version'], { env, timeoutMs: VERSION_TIMEOUT_MS });
  if (!res || res.code !== 0) return undefined;
  const text = String(res.stdout || '');
  const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(text);
  if (m) return m[1].slice(0, 64);
  return clampText(text.split(/\r?\n/)[0] || '', 64);
}

async function runFxStatus(fxPath, env) {
  const res = await runCapture(fxPath, ['status', '--json'], { env, timeoutMs: STATUS_TIMEOUT_MS });
  if (!res) return null;
  const parsed = parseJsonObject(res.stdout);
  if (!parsed && res.stderr.trim()) log('fx status stderr:', res.stderr.trim().slice(0, 300));
  return parsed;
}

// ---- Concurrency coalescing ----

const inflight = new Map();
function dedupe(key, fn) {
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => fn())().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

// ---- RPC methods ----

async function handleDetect() {
  const located = locateFx();
  if (!located) return { installed: false };
  const env = childEnv();
  const version = await runFxVersion(located.fxPath, env);
  const status = await runFxStatus(located.fxPath, env);
  const out = { installed: true, cliPath: located.fxPath, source: located.source };
  if (version) out.version = String(version).slice(0, 64);
  if (status) out.account = mapStatusToDetectAccount(status);
  return out;
}

function probeWithFx(located) {
  return new Promise((resolve, reject) => {
    let cwd;
    try {
      cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-probe-'));
    } catch (e) {
      reject(new Error('failed to create probe temp directory: ' + messageOf(e)));
      return;
    }

    let child;
    try {
      child = spawn(located.fxPath, ['acp'], {
        cwd,
        env: childEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      rmRfRetry(cwd);
      reject(new Error('failed to start `fx acp`: ' + messageOf(e)));
      return;
    }
    activeProbeChild = child;
    activeProbeCwd = cwd;

    let settled = false;
    let stderrTail = '';
    let nextId = 1;
    const pending = new Map();
    const overallTimer = setTimeout(() => finish(new Error('model probe timed out (30s)')), PROBE_TIMEOUT_MS);

    // On Windows the child cwd handle is released a little after the process
    // dies; retry synchronously a few times, then asynchronously as a backstop.
    function rmRfRetry(dir) {
      for (let i = 0; i < 10; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch {}
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } catch { break; }
      }
      let tries = 0;
      const step = () => {
        try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch {}
        if (++tries < 8) setTimeout(step, 250);
      };
      setTimeout(step, 500);
    }

    function finish(err, result) {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      try { if (child.stdin) child.stdin.destroy(); } catch {}
      try { child.kill(); } catch {}
      activeProbeChild = null;
      activeProbeCwd = null;
      rmRfRetry(cwd);
      if (err) {
        if (stderrTail.trim()) log('probe stderr:', stderrTail.trim().slice(-600));
        reject(err);
      } else {
        resolve(result);
      }
    }

    child.stderr.on('data', (d) => { stderrTail = (stderrTail + String(d)).slice(-2000); });
    child.on('error', (e) => finish(new Error('`fx acp` process error: ' + messageOf(e))));

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (raw) => {
      const line = String(raw).trim();
      if (!line) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg && msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(messageOf(msg.error.message) || ('error ' + msg.error.code)));
        else entry.resolve(msg.result);
      }
      // Notifications and agent-to-client requests are ignored (the probe
      // never sends a prompt).
    });

    function request(method, params, timeoutMs) {
      return new Promise((res, rej) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          if (pending.has(id)) { pending.delete(id); rej(new Error('timed out: ' + method)); }
        }, timeoutMs);
        pending.set(id, { resolve: res, reject: rej, timer });
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        } catch (e) {
          clearTimeout(timer);
          pending.delete(id);
          rej(new Error('write failed: ' + messageOf(e)));
        }
      });
    }

    (async () => {
      try {
        await request('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        }, 10000);
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
        } catch {}
        const sn = await request('session/new', { cwd, mcpServers: [] }, 20000);
        const parsed = parseSessionNewResult(sn || {});
        if (sn && sn.sessionId) {
          try { await request('session/close', { sessionId: sn.sessionId }, 3000); } catch {}
        }
        finish(null, parsed);
      } catch (e) {
        finish(new Error('model probe failed: ' + messageOf(e)));
      }
    })();
  });
}

let probeCache = null;
let probeInFlight = null;

// Best-effort: attach Cindy-publishable reasoning efforts per model from
// `fx models ls --json`. Any failure (timeout, shape drift, custom provider
// without efforts) degrades to models without an effort selector.
async function attachEffortsBestEffort(located, result) {
  if (!result || !Array.isArray(result.models) || result.models.length === 0) return result;
  try {
    const res = await runCapture(located.fxPath, ['models', 'ls', '--json'], {
      env: childEnv(),
      timeoutMs: 10000,
    });
    const parsed = res && parseJsonObject(res.stdout);
    const list = parsed && Array.isArray(parsed.models) ? parsed.models : null;
    if (!list) return result;
    const byId = {};
    for (const m of list) {
      if (m && typeof m.id === 'string' && Array.isArray(m.efforts)) byId[m.id] = m.efforts;
    }
    return { ...result, models: attachModelEfforts(result.models, byId) };
  } catch {
    return result;
  }
}

function handleProbeModels() {
  if (probeCache && Date.now() - probeCache.at < PROBE_CACHE_TTL_MS) {
    return Promise.resolve(probeCache.result);
  }
  if (probeInFlight) return probeInFlight;
  probeInFlight = (async () => {
    const located = locateFx();
    if (!located) return { models: [], modes: DEFAULT_MODES.slice(), notInstalled: true };
    const result = await probeWithFx(located);
    return attachEffortsBestEffort(located, result);
  })().then((result) => {
    probeInFlight = null;
    if (result && result.notInstalled) {
      // Not installed: return empty lists without caching, so the next probe
      // right after installation succeeds immediately.
      return { models: [], modes: DEFAULT_MODES.slice() };
    }
    probeCache = { at: Date.now(), result };
    return result;
  }, (e) => {
    probeInFlight = null;
    throw e;
  });
  return probeInFlight;
}

// ---- Usage ----

async function probeAccountUsage(accountDir) {
  const located = locateFx();
  if (!located) return null;
  const res = await runCapture(located.fxPath, ['usage', '--json'], {
    env: envForAccountDir(accountDir),
    timeoutMs: USAGE_TIMEOUT_MS,
  });
  if (!res) return null;
  const parsed = parseJsonObject(res.stdout);
  if (!parsed) {
    if (res.stderr.trim()) log('fx usage stderr:', res.stderr.trim().slice(0, 300));
    return null;
  }
  return mapUsageSnapshot(parsed);
}

// Throttling: short TTL while active (5 min) + long cooldown while idle
// (60 min). The host may poll usage frequently (desktop, menu bar, widget,
// phone), so concurrent probes coalesce and processes start sparingly.
const USAGE_ACTIVE_TTL_MS = 5 * 60 * 1000;
const USAGE_IDLE_TTL_MS = 60 * 60 * 1000;
const USAGE_ACTIVE_WINDOW_MS = 10 * 60 * 1000;
const USAGE_NULL_TTL_MS = USAGE_ACTIVE_TTL_MS;

// accountDir -> { lastAttemptAt, lastSuccessAt, lastActivityAt, cached }
const usageThrottle = new Map();

function usageStateFor(accountDir) {
  let st = usageThrottle.get(accountDir);
  if (!st) {
    st = { lastAttemptAt: 0, lastSuccessAt: 0, lastActivityAt: 0, cached: null };
    usageThrottle.set(accountDir, st);
  }
  return st;
}

async function handleUsage(params) {
  const p = params || {};
  const dir = typeof p.accountDir === 'string' ? p.accountDir.trim() : '';
  const st = usageStateFor(dir);
  const now = Date.now();
  // Judge activity from the previous call's timestamp: this call itself is
  // always inside the 10-minute window, so refresh after checking.
  const wasActive = st.lastActivityAt > 0 && now - st.lastActivityAt <= USAGE_ACTIVE_WINDOW_MS;
  st.lastActivityAt = now;

  if (st.cached) {
    const age = now - st.cached.at;
    const ttl = st.cached.short
      ? USAGE_NULL_TTL_MS
      : (wasActive ? USAGE_ACTIVE_TTL_MS : USAGE_IDLE_TTL_MS);
    if (age < ttl) return st.cached.result;
  }

  return dedupe('usage:' + dir, async () => {
    st.lastAttemptAt = Date.now();
    const result = await probeAccountUsage(dir);
    const empty = result === null || result === undefined;
    st.cached = { at: Date.now(), short: empty, result: empty ? null : result };
    if (!empty) st.lastSuccessAt = Date.now();
    return st.cached.result;
  });
}

async function handleAccountStatus(params) {
  const p = params || {};
  const located = locateFx();
  if (!located) return { state: 'signed-out' };
  const accountDir = typeof p.accountDir === 'string' ? p.accountDir.trim() : '';
  const status = await runFxStatus(located.fxPath, envForAccountDir(accountDir));
  return mapStatusToAccount(status);
}

function handleEcho(params) {
  return { text: String((params && params.text) || '') };
}

const METHODS = {
  detect: (params) => dedupe('detect', () => handleDetect(params)),
  probeModels: () => handleProbeModels(),
  usage: (params) => handleUsage(params),
  accountStatus: (params) => {
    const dir = params && typeof params.accountDir === 'string' ? params.accountDir.trim() : '';
    return dedupe('accountStatus:' + dir, () => handleAccountStatus(params));
  },
  echo: (params) => handleEcho(params),
};

// ---- JSON-RPC stdio server ----

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function hasId(req) {
  return req && req.id !== undefined;
}

function startServer() {
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const s = String(line).trim();
    if (!s) return;
    let req;
    try {
      req = JSON.parse(s);
    } catch {
      reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
      if (hasId(req)) reply({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    const handler = METHODS[req.method];
    if (!handler) {
      if (hasId(req)) reply({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found: ' + req.method } });
      return;
    }
    Promise.resolve()
      .then(() => handler(req.params && typeof req.params === 'object' ? req.params : {}))
      .then((result) => {
        if (hasId(req)) reply({ jsonrpc: '2.0', id: req.id, result });
      })
      .catch((e) => {
        log('RPC', req.method, 'failed:', messageOf(e));
        if (hasId(req)) {
          reply({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: messageOf(e) } });
        }
      });
  });

  process.on('unhandledRejection', (e) => log('unhandledRejection:', messageOf(e)));
  process.on('uncaughtException', (e) => {
    log('uncaughtException:', messageOf(e));
    process.exit(1);
  });
  process.on('exit', () => {
    try { if (activeProbeChild) activeProbeChild.kill(); } catch {}
    try { if (activeProbeCwd) fs.rmSync(activeProbeCwd, { recursive: true, force: true }); } catch {}
  });
}

// Unconditional (see header): Cindy require()s this entry from its bootstrap.
startServer();
