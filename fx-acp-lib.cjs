'use strict';

// Pure helpers for fx-acp.cjs, kept side-effect free so tests can require
// them without starting the bridge. (The bridge entry itself must start
// unconditionally on load: Cindy loads harness entries via require() from
// its bootstrap, so `require.main === module` is false inside the plugin.)

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const INSTALL_CMD = 'curl -fsSL https://fx.sh/setup.sh | bash';

// ACP error classification: matched case-insensitively against error.message,
// in array order. A hit injects error.data._meta.cindy = { kind, resetsAt? };
// a miss passes the line through unchanged.
const ACP_ERROR_PATTERNS = [
  { kind: 'usage-limit', re: /quota|credit|insufficient|exhausted|usage limit|limit reached|out of credits|spend limit|budget[^\n]{0,40}(exceeded|reached|limit)/i },
  { kind: 'overloaded', re: /overloaded|too many requests|rate limit|\b429\b|\b503\b|busy|temporarily unavailable|capacity/i },
  { kind: 'auth-required', re: /authentication required|not logged in|unauthorized|\b401\b|login required|sign in|please log in|run fx login|fx needs access|needs access to|credential[^\n]{0,40}(missing|unavailable|expired|required)/i },
];

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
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

// ---- fx binary location ----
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
  const tried = [];

  const override = environ.FX_PATH;
  if (override && override.trim()) {
    const resolved = resolveExplicitValue(override.trim());
    if (resolved) return { fxPath: resolved, source: 'FX_PATH' };
    tried.push('FX_PATH=' + override + ' (no executable fx there)');
  }

  for (const candidate of pathCandidates(environ)) {
    const found = classifyFxFile(candidate);
    if (found) return { fxPath: found, source: 'PATH' };
  }

  for (const candidate of fixedCandidates()) {
    const found = classifyFxFile(candidate);
    if (found) return { fxPath: found, source: 'well-known location' };
    tried.push(candidate);
  }

  return { fxPath: null, source: null, tried };
}

// ---- ACP error classification ----

function classifyAcpError(err) {
  const message = err && typeof err.message === 'string' ? err.message : '';
  if (!message) return null;
  for (const entry of ACP_ERROR_PATTERNS) {
    if (entry.re.test(message)) return entry.kind;
  }
  return null;
}

// Only surface a reset timestamp when the error payload obviously carries one.
function extractResetsAt(err) {
  const data = err && err.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  for (const key of ['resetsAt', 'resetAt', 'reset_at', 'retryAfter', 'retry_after']) {
    const v = data[key];
    if (typeof v === 'string' && v) return v;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

// On a hit, return the message with error.data._meta.cindy injected (existing
// _meta fields are preserved); on a miss return null.
function injectCindyErrorMeta(msg) {
  const kind = classifyAcpError(msg.error);
  if (!kind) return null;
  const cindy = { kind };
  const resetsAt = extractResetsAt(msg.error);
  if (resetsAt) cindy.resetsAt = resetsAt;
  const err = msg.error;
  if (!err.data || typeof err.data !== 'object' || Array.isArray(err.data)) err.data = {};
  if (!err.data._meta || typeof err.data._meta !== 'object' || Array.isArray(err.data._meta)) {
    err.data._meta = {};
  }
  err.data._meta.cindy = cindy;
  return msg;
}

// Boolean flag in `--flag=value` form: explicit false/0 means off, anything
// else (including empty) means on.
function flagEnabled(arg) {
  const v = arg.slice(arg.indexOf('=') + 1).trim().toLowerCase();
  return !(v === 'false' || v === '0');
}

function parseArgs(argv) {
  const parsed = { accountDir: null, remoteWorkspace: false, guestWorkspace: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cindy-account-dir') {
      parsed.accountDir = argv[++i] ?? '';
    } else if (arg.startsWith('--cindy-account-dir=')) {
      parsed.accountDir = arg.slice('--cindy-account-dir='.length);
    } else if (arg === '--cindy-remote-workspace') {
      parsed.remoteWorkspace = true;
    } else if (arg.startsWith('--cindy-remote-workspace=')) {
      parsed.remoteWorkspace = flagEnabled(arg);
    } else if (arg === '--cindy-guest-workspace') {
      parsed.guestWorkspace = true;
    } else if (arg.startsWith('--cindy-guest-workspace=')) {
      parsed.guestWorkspace = flagEnabled(arg);
    }
  }
  return parsed;
}

// ---- [context] notice chunks ----
// fx sends context-budget notices (skill catalog shortened, MCP schema
// budget exceeded, ...) as standalone agent_message_chunk text starting with
// "[context] " when the client does not advertise `session.notices`. Cindy
// does not, so they would otherwise show up as stray assistant text. A chunk
// consisting solely of such lines is a notice, not model output, and the
// bridge drops it (presentation only; the model still saw the full context).

function isContextNoticeChunk(msg) {
  if (!msg || typeof msg !== 'object' || msg.method !== 'session/update') return false;
  const params = msg.params;
  if (!params || typeof params !== 'object') return false;
  const update = params.update;
  if (!update || typeof update !== 'object' || update.sessionUpdate !== 'agent_message_chunk') return false;
  const content = update.content;
  if (!content || typeof content !== 'object' || content.type !== 'text') return false;
  const text = content.text;
  if (typeof text !== 'string' || !text) return false;
  // fx may batch several notices into one chunk, separate them with blank
  // lines, and pad them with newlines. Treat a chunk as a notice when every
  // non-blank line is one; a chunk that also carries model output is kept.
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  return lines.every((line) => line === '[context]' || line.startsWith('[context] '));
}

// ---- Steering translation ----
// Cindy drives mid-turn steering with `_session/steering` when the agent
// declares `_meta.steering.supported` at the top level of its initialize
// result. fx instead steers via a normal session/prompt carrying
// `_meta.fx.steer: true`, and reports absorbed/dropped in that response's
// `_meta.fx.steering`. The bridge translates between the two shapes.

// Declare steering on an initialize response when fx offers it. Mutates and
// returns true when the declaration was added.
function declareSteering(msg) {
  const result = msg && typeof msg === 'object' ? msg.result : null;
  if (!result || typeof result !== 'object') return false;
  const caps = result.agentCapabilities;
  const fxMeta = caps && typeof caps === 'object' ? caps._meta : null;
  const fxCaps = fxMeta && typeof fxMeta === 'object' ? fxMeta.fx : null;
  if (!fxCaps || typeof fxCaps !== 'object' || fxCaps.steering !== true) return false;
  if (!result._meta || typeof result._meta !== 'object' || Array.isArray(result._meta)) result._meta = {};
  result._meta.steering = { supported: true };
  return true;
}

// Rewrite a Cindy `_session/steering` request into the fx steering prompt.
// Returns the rewritten message, or null when the input is not translatable.
function rewriteSteeringRequest(msg) {
  if (!msg || typeof msg !== 'object' || msg.method !== '_session/steering') return null;
  const params = msg.params;
  if (!params || typeof params !== 'object' || !Array.isArray(params.prompt)) return null;
  return {
    jsonrpc: '2.0',
    id: msg.id,
    method: 'session/prompt',
    params: {
      sessionId: params.sessionId,
      prompt: params.prompt,
      _meta: { fx: { steer: true } },
    },
  };
}

// Map an fx steering-prompt response back to a Cindy steering outcome.
// Returns the outcome result object, or null to pass the message through.
function mapSteeringResponse(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.error && typeof msg.error === 'object') {
    // fx rejects steering with -32600 when no turn is running; Cindy should
    // send the message as a fresh prompt instead.
    if (msg.error.code === -32600) return { outcome: 'promptRequired', reason: 'noRunningTurn' };
    return null;
  }
  const result = msg.result;
  const fxMeta = result && typeof result === 'object' ? result._meta : null;
  const steering = fxMeta && typeof fxMeta === 'object' && fxMeta.fx && typeof fxMeta.fx === 'object'
    ? fxMeta.fx.steering
    : null;
  if (steering === 'absorbed') return { outcome: 'injected' };
  if (steering === 'dropped') return { outcome: 'promptRequired', reason: 'noRunningTurn' };
  return null;
}

function steeringIdKey(id) {
  return typeof id + ':' + String(id);
}

module.exports = {
  INSTALL_CMD,
  ACP_ERROR_PATTERNS,
  classifyAcpError,
  extractResetsAt,
  injectCindyErrorMeta,
  flagEnabled,
  parseArgs,
  locateFx,
  expandHome,
  isContextNoticeChunk,
  declareSteering,
  rewriteSteeringRequest,
  mapSteeringResponse,
  steeringIdKey,
};
