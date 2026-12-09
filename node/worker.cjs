'use strict';

// fx-harness worker -- JSON-RPC over stdio (CommonJS, node: built-ins only).
// stdout carries JSON-RPC lines only; logs go to stderr.
// Methods: detect / probeModels / usage / accountStatus / echo.
//
// fx is a native binary, so unlike JS-based CLIs this worker needs no system
// Node to run it: it spawns the fx binary directly for `--version`,
// `status --json`, `usage --json`, and ACP model probing (`fx acp`).

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const DEFAULT_MODES = ['auto', 'ask', 'full-access'];
const FIND_TIMEOUT_MS = 10000;
const VERSION_TIMEOUT_MS = 10000;
const STATUS_TIMEOUT_MS = 15000;
const USAGE_TIMEOUT_MS = 20000;
const PROBE_TIMEOUT_MS = 30000;
const PROBE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_MODELS = 1000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_TEXT = 200;

let activeProbeChild = null;
let activeProbeCwd = null;

function log(...args) {
  const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  try { process.stderr.write('[fx-harness] ' + line + '\n'); } catch {}
}

function messageOf(e) {
  return String((e && e.message) || e);
}

function clampText(value, max) {
  const limit = max === undefined ? MAX_TEXT : max;
  if (typeof value !== 'string') return undefined;
  const s = value.trim();
  if (!s) return undefined;
  return s.length > limit ? s.slice(0, limit) : s;
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function isExecutableFile(p) {
  if (!isFile(p)) return false;
  if (process.platform === 'win32') return true;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

// ---- fx binary location (kept in sync with fx-acp.cjs) ----
// Order: FX_PATH (file, or directory containing `fx`) -> PATH entries ->
// well-known install locations (the official installer uses ~/.local/bin).

function fxFileNames() {
  return process.platform === 'win32' ? ['fx.exe', 'fx'] : ['fx'];
}

function classifyFxFile(p) {
  if (!p || !isExecutableFile(p)) return null;
  let real = p;
  try { real = fs.realpathSync(p); } catch {}
  return isExecutableFile(real) ? real : path.resolve(p);
}

function resolveExplicitValue(value) {
  const p = path.resolve(expandHome(value));
  const direct = classifyFxFile(p);
  if (direct) return direct;
  for (const name of fxFileNames()) {
    const found = classifyFxFile(path.join(p, name));
    if (found) return found;
  }
  return null;
}

function pathCandidates(environ) {
  const out = [];
  for (const dir of String((environ || process.env).PATH || '').split(path.delimiter)) {
    const d = dir.trim().replace(/^"|"$/g, '');
    if (!d) continue;
    for (const name of fxFileNames()) out.push(path.join(d, name));
  }
  return out;
}

function fixedCandidates() {
  const home = os.homedir();
  const dirs = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.fx', 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
  ];
  const out = [];
  for (const dir of dirs) for (const name of fxFileNames()) out.push(path.join(dir, name));
  return out;
}

function locateFx(env) {
  const environ = env || process.env;
  const override = environ.FX_PATH;
  if (override && override.trim()) {
    const resolved = resolveExplicitValue(override.trim());
    if (resolved) return { fxPath: resolved, source: 'FX_PATH' };
  }
  for (const candidate of pathCandidates(environ)) {
    const found = classifyFxFile(candidate);
    if (found) return { fxPath: found, source: 'PATH' };
  }
  for (const candidate of fixedCandidates()) {
    const found = classifyFxFile(candidate);
    if (found) return { fxPath: found, source: 'well-known location' };
  }
  return null;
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

// Parse a JSON object from command output, tolerating surrounding noise.
function parseJsonObject(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try {
    const obj = JSON.parse(s);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
  } catch {}
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(s.slice(start, end + 1));
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch {}
  }
  return null;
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

// `fx status --json` reports `auth` as the active credential source label
// ("fx login", "configured provider", "Codex subscription", ...) or
// "missing" when nothing is configured. There is no user email/name to show;
// the display identity is the team, else the connected provider(s), else the
// configured provider name, else the auth label itself.
function mapStatusToAccount(status) {
  if (!status || typeof status.auth !== 'string' || !status.auth || status.auth === 'missing') {
    return { state: 'signed-out' };
  }
  const identity = {};
  let name = clampText(status.team);
  if (!name && Array.isArray(status.connected_providers)) {
    name = clampText(status.connected_providers.filter((v) => typeof v === 'string').join(', '));
  }
  if (!name && typeof status.connected_providers === 'string') {
    name = clampText(status.connected_providers);
  }
  if (!name) name = clampText(status.model_source);
  if (!name) name = clampText(status.auth);
  if (name) identity.name = name;
  const out = { state: 'signed-in' };
  if (name) out.identity = identity;
  const plan = clampText(status.auth);
  if (plan) out.plan = plan;
  return out;
}

function mapStatusToDetectAccount(status) {
  if (!status || typeof status.auth !== 'string' || !status.auth || status.auth === 'missing') {
    return { loggedIn: false };
  }
  const account = mapStatusToAccount(status);
  const out = { loggedIn: true };
  if (account.identity && account.identity.name) out.name = account.identity.name;
  if (account.plan) out.plan = account.plan;
  const auth = clampText(status.auth);
  if (auth) out.auth = auth;
  const model = clampText(status.model);
  if (model) out.model = model;
  return out;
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

// Parse an ACP `session/new` result from fx into Cindy's model/mode lists.
// fx advertises models and modes as `configOptions`; standard ACP
// `models.availableModels` / `modes.availableModes` are accepted as fallback.
function parseSessionNewResult(result) {
  const res = result && typeof result === 'object' ? result : {};
  const configOptions = Array.isArray(res.configOptions) ? res.configOptions : [];
  const modelOption = configOptions.find((o) => o && o.id === 'model');
  const modeOption = configOptions.find((o) => o && o.id === 'mode');

  const models = [];
  const seen = new Set();
  const pushModel = (id, name, description) => {
    if (typeof id !== 'string' || !id || seen.has(id)) return;
    seen.add(id);
    const entry = { id: id.slice(0, 256), name: clampText(name) || id.slice(0, 256) };
    const desc = clampText(description);
    if (desc) entry.description = desc;
    models.push(entry);
  };

  if (modelOption && Array.isArray(modelOption.options)) {
    for (const o of modelOption.options) {
      if (o && typeof o === 'object') pushModel(o.value, o.name);
    }
  }
  if (models.length === 0 && res.models && Array.isArray(res.models.availableModels)) {
    for (const m of res.models.availableModels) {
      if (m && typeof m === 'object') pushModel(m.modelId, m.name, m.description);
    }
  }

  let modes = [];
  if (res.modes && Array.isArray(res.modes.availableModes)) {
    modes = res.modes.availableModes
      .map((m) => (typeof m === 'string' ? m : (m && typeof m.id === 'string' ? m.id : null)))
      .filter(Boolean);
  }
  if (modes.length === 0 && modeOption && Array.isArray(modeOption.options)) {
    modes = modeOption.options
      .map((o) => (o && typeof o.value === 'string' ? o.value : null))
      .filter(Boolean);
  }
  if (modes.length === 0) modes = DEFAULT_MODES.slice();

  return { models: models.slice(0, MAX_MODELS), modes: modes.slice(0, 50) };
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

function handleProbeModels() {
  if (probeCache && Date.now() - probeCache.at < PROBE_CACHE_TTL_MS) {
    return Promise.resolve(probeCache.result);
  }
  if (probeInFlight) return probeInFlight;
  probeInFlight = (async () => {
    const located = locateFx();
    if (!located) return { models: [], modes: DEFAULT_MODES.slice(), notInstalled: true };
    return probeWithFx(located);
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
//
// `fx usage --json` (schema v2) reports spend/tokens plus, depending on the
// provider, a budget (AI Gateway) or limit windows (Codex / Grok). Map what
// faithfully represents Cindy's usage snapshot { updatedAt, windows,
// balances }; return null when nothing mappable is available (for example a
// configured/custom provider, or status failed/unavailable), so callers hide
// the usage row instead of showing misleading numbers.

function clampPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, value));
}

function windowMinutesForPeriod(period) {
  if (period === 'daily') return 1440;
  if (period === 'weekly') return 10080;
  return null; // monthly/none: no fixed length to claim
}

function periodLabel(fallback, value) {
  const map = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' };
  const label = value && map[String(value).toLowerCase()];
  return label || fallback;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function mapUsageSnapshot(usage, nowMs) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  if (usage.status === 'failed' || usage.status === 'unavailable') return null;

  const windows = [];
  const balances = [];

  // AI Gateway budget: remaining = (limit - spent) / limit.
  const budget = usage.budget;
  if (budget && typeof budget === 'object' && !Array.isArray(budget)) {
    const limit = finiteNumber(budget.limit);
    const spent = finiteNumber(budget.spent);
    if (limit !== null && limit > 0 && spent !== null) {
      const remaining = clampPercent(((limit - Math.max(0, spent)) / limit) * 100);
      if (remaining !== null) {
        const w = {
          label: periodLabel('Budget', budget.period),
          remainingPercent: remaining,
        };
        const minutes = windowMinutesForPeriod(String(budget.period || '').toLowerCase());
        if (minutes) w.windowMinutes = minutes;
        windows.push(w);
      }
    }
  }

  // Codex (ChatGPT plan): each named limit has up to two windows with
  // used_percent / window_seconds / resets_at_ms.
  const codex = usage.codex;
  if (codex && typeof codex === 'object' && !Array.isArray(codex) && Array.isArray(codex.limits)) {
    for (const limit of codex.limits) {
      if (!limit || typeof limit !== 'object') continue;
      const name = clampText(limit.name) || 'Limit';
      for (const slot of ['primary', 'secondary']) {
        const win = limit[slot];
        if (!win || typeof win !== 'object') continue;
        const used = finiteNumber(win.used_percent);
        if (used === null) continue;
        const remaining = clampPercent(100 - used);
        if (remaining === null) continue;
        const w = { label: name, remainingPercent: remaining };
        const resetsAt = finiteNumber(win.resets_at_ms);
        if (resetsAt !== null) w.resetsAt = resetsAt;
        const seconds = finiteNumber(win.window_seconds);
        if (seconds !== null && seconds > 0) w.windowMinutes = Math.round(seconds / 60);
        windows.push(w);
      }
    }
  }

  // Grok: percent of the plan allowance used this period, plus prepaid
  // credits left (US cents).
  const grok = usage.grok;
  if (grok && typeof grok === 'object' && !Array.isArray(grok)) {
    const used = finiteNumber(grok.used_percent);
    if (used !== null) {
      const remaining = clampPercent(100 - used);
      if (remaining !== null) {
        const w = {
          label: periodLabel('Grok', grok.period),
          remainingPercent: remaining,
        };
        const resetsAt = finiteNumber(grok.resets_at_ms);
        if (resetsAt !== null) w.resetsAt = resetsAt;
        const minutes = windowMinutesForPeriod(String(grok.period || '').toLowerCase());
        if (minutes) w.windowMinutes = minutes;
        windows.push(w);
      }
    }
    const prepaidCents = finiteNumber(grok.prepaid_cents);
    if (prepaidCents !== null && prepaidCents >= 0) {
      balances.push({ currency: 'USD', amount: (prepaidCents / 100).toFixed(2) });
    }
  }

  if (windows.length === 0 && balances.length === 0) return null;

  const fetchedAt = finiteNumber(usage.fetched_at_ms);
  return {
    updatedAt: fetchedAt !== null ? fetchedAt : (typeof nowMs === 'number' ? nowMs : Date.now()),
    windows,
    balances,
  };
}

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

module.exports = {
  DEFAULT_MODES,
  locateFx,
  parseJsonObject,
  mapStatusToAccount,
  mapStatusToDetectAccount,
  parseSessionNewResult,
  mapUsageSnapshot,
  periodLabel,
};

if (require.main === module) {
  startServer();
}
