'use strict';

// Pure helpers for worker.cjs, kept side-effect free so tests can require
// them without starting the RPC server. (The worker entry itself must start
// unconditionally on load: Cindy loads entries via require() from its
// bootstrap, so `require.main === module` is false inside the plugin.)

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_MODES = ['auto', 'ask', 'full-access'];
// Cindy accepts at most 200 models per harness entry; publishing more
// rejects the whole PUT /harnesses request, so cap at the host limit.
const MAX_MODELS = 200;
const MAX_TEXT = 200;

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

// ---- fx binary location (kept in sync with fx-acp-lib.cjs) ----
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
    const entry = { id: id.slice(0, 256), name: clampText(name) || id.slice(0, 200) };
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

  // Keep the session's current model first so the 200-model publish cap can
  // never drop the model the user is actually running.
  const currentValue = modelOption && typeof modelOption.currentValue === 'string'
    ? modelOption.currentValue
    : null;
  let ordered = models;
  if (currentValue) {
    const idx = models.findIndex((m) => m.id === currentValue);
    if (idx > 0) ordered = [models[idx], ...models.slice(0, idx), ...models.slice(idx + 1)];
  }

  const currentMode = res.modes && typeof res.modes.currentModeId === 'string'
    ? res.modes.currentModeId
    : (modeOption && typeof modeOption.currentValue === 'string' ? modeOption.currentValue : null);

  return { models: ordered.slice(0, MAX_MODELS), modes: modes.slice(0, 50), currentMode };
}

// ---- Usage mapping ----
//
// `fx usage --json` (schema v2) reports spend/token totals plus, depending on
// the provider, a budget (AI Gateway) or limit windows (Codex / Grok). Map
// what faithfully represents Cindy's usage snapshot { updatedAt, windows,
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

// Reasoning-effort tiers Cindy understands. fx model catalogs may also list
// "auto"/"none" etc.; those have no Cindy equivalent and are not published.
const CINDY_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function filterCindyEfforts(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const v of list) {
    if (typeof v === 'string' && CINDY_EFFORTS.includes(v) && !out.includes(v)) out.push(v);
  }
  return out.slice(0, 16);
}

// Attach published efforts to probe models from an id -> efforts lookup
// (typically built from `fx models ls --json`). Models without a mappable
// effort list are returned unchanged (no effort selector in Cindy).
function attachModelEfforts(models, effortsById) {
  if (!Array.isArray(models)) return models;
  return models.map((m) => {
    const efforts = filterCindyEfforts(effortsById && effortsById[m && m.id]);
    return efforts.length ? { ...m, efforts } : m;
  });
}

module.exports = {
  DEFAULT_MODES,
  MAX_MODELS,
  CINDY_EFFORTS,
  filterCindyEfforts,
  attachModelEfforts,
  clampText,
  locateFx,
  parseJsonObject,
  mapStatusToAccount,
  mapStatusToDetectAccount,
  parseSessionNewResult,
  mapUsageSnapshot,
  periodLabel,
};
