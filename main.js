// fx-harness brain (browser sandbox):
// - On startup and on harnesses-refresh-requested: detect the fx binary,
//   probe models, and publish engine state via PUT /harnesses;
// - Serve status queries and refreshes to the settings page over
//   BroadcastChannel;
// - Keep the scaffold's node_echo tool handling.
//
// Note: this harness deliberately does not set `remoteWorkspace`. `fx acp`
// cannot disable fx's built-in tools, so a remote task would operate on this
// computer's files; the ACP bridge fails closed if Cindy sends a remote or
// guest workspace flag anyway.

const HARNESS_ID = 'fx';
// Cindy only accepts its own permission-tier ids in a published entry
// (default / acceptEdits / auto / plan); anything else is filtered out.
// Map fx's native ACP modes onto them: ask is Cindy's per-action confirm
// tier (default), and full-access has no published equivalent because Cindy
// appends its own full-access tier to the menu.
const FX_MODE_TO_CINDY = {
  auto: 'auto',
  ask: 'default',
  default: 'default',
  'accept-edits': 'acceptEdits',
  acceptEdits: 'acceptEdits',
  plan: 'plan',
};
const FALLBACK_MODES = ['default', 'auto'];

function mapFxModes(nativeModes, currentModeNative) {
  const mapped = [];
  if (Array.isArray(nativeModes)) {
    for (const m of nativeModes) {
      const cindyId = FX_MODE_TO_CINDY[m];
      if (cindyId && !mapped.includes(cindyId)) mapped.push(cindyId);
    }
  }
  const modes = mapped.length ? mapped : FALLBACK_MODES.slice();
  const currentMapped = FX_MODE_TO_CINDY[currentModeNative];
  const defaultMode = modes.includes(currentMapped)
    ? currentMapped
    : (modes.includes('auto') ? 'auto' : modes[0]);
  return { modes, defaultMode };
}
const INSTALL_CMD = 'curl -fsSL https://fx.sh/setup.sh | bash';
const CHANNEL_NAME = 'fx-harness';

const channel = new BroadcastChannel(CHANNEL_NAME);
const handledReqIds = new Set();
let refreshInFlight = null;

function log(...args) {
  console.log('[fx-harness]', ...args);
}

function messageOf(e) {
  return String((e && e.message) || e);
}

async function rpc(method, params, timeoutMs) {
  const response = await cindy.node.request({ method, params, timeoutMs });
  if (!response.ok) throw new Error(response.message || (method + ' failed'));
  return response.result;
}

async function runDetect() {
  try {
    return await rpc('detect', {}, 30000);
  } catch (e) {
    log('detect failed:', messageOf(e));
    return { installed: false, detectError: messageOf(e) };
  }
}

async function fetchAccount() {
  try {
    return await rpc('accountStatus', { harnessId: HARNESS_ID }, 30000);
  } catch (e) {
    log('accountStatus failed:', messageOf(e));
    return null;
  }
}

// Usage is throttled/cached on the worker side; any failure degrades to null.
async function fetchUsage() {
  try {
    return await rpc('usage', { harnessId: HARNESS_ID }, 10000);
  } catch (e) {
    log('usage failed:', messageOf(e));
    return null;
  }
}

function buildEntry(detect, models, modesInfo) {
  const installed = !!(detect && detect.installed && !detect.detectError);
  const info = modesInfo || mapFxModes(null, null);
  const entry = { id: HARNESS_ID, available: installed, modes: info.modes.slice(), accounts: { methods: [] } };
  if (info.defaultMode) entry.defaultMode = info.defaultMode;
  if (installed) {
    if (detect.version) entry.version = String(detect.version).slice(0, 64);
    entry.models = Array.isArray(models) ? models : [];
    // No `remoteWorkspace` here: see the header note. Publishing it would
    // route remote tasks to an agent that cannot keep its built-in tools off.
  } else {
    entry.reason = 'not-installed';
    entry.message = INSTALL_CMD;
  }
  return entry;
}

async function putHarnesses(entry) {
  try {
    const res = await fetch('/harnesses', { method: 'PUT', body: JSON.stringify({ harnesses: [entry] }) });
    if (res.status === 404 || res.status === 403) return; // old Cindy / manifest does not declare it: ignore silently
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).slice(0, 300); } catch {}
      log('PUT /harnesses -> HTTP', res.status, detail);
    }
  } catch (e) {
    log('PUT /harnesses failed:', messageOf(e));
  }
}

function broadcastStatus(data) {
  try { channel.postMessage({ type: 'fx-status', data }); } catch {}
}

// Full refresh: detect + probeModels + usage + PUT /harnesses (publishes
// `available` even when the model list comes back empty).
async function refresh() {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const detect = await runDetect();
      const installed = !!(detect && detect.installed && !detect.detectError);
      let models = [];
      let modesInfo = mapFxModes(null, null);
      if (installed) {
        try {
          const probe = await rpc('probeModels', {}, 60000);
          models = (probe && Array.isArray(probe.models)) ? probe.models : [];
          modesInfo = mapFxModes(probe && probe.modes, probe && probe.currentMode);
        } catch (e) {
          log('probeModels failed:', messageOf(e));
        }
      }
      if (!detect || !detect.detectError) {
        await putHarnesses(buildEntry(detect, models, modesInfo));
      }
      const account = installed ? await fetchAccount() : null;
      const usage = await fetchUsage();
      const data = { detect, account, usage, models, updatedAt: Date.now() };
      broadcastStatus(data);
      return data;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

// Lightweight status: detect + accountStatus + usage (no model probe, no publish).
async function statusOnly() {
  const detect = await runDetect();
  const installed = !!(detect && detect.installed && !detect.detectError);
  let account = null;
  if (installed) {
    account = await fetchAccount();
    if (!account && detect.account) {
      account = {
        state: detect.account.loggedIn ? 'signed-in' : 'signed-out',
        identity: detect.account.loggedIn && detect.account.name
          ? { name: detect.account.name }
          : undefined,
        plan: detect.account.plan,
      };
      if (!account.identity) delete account.identity;
    }
  }
  const usage = await fetchUsage();
  return { detect, account, usage, updatedAt: Date.now() };
}

channel.onmessage = (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'fx-request') {
    const reqId = String(msg.reqId || '');
    if (!reqId || handledReqIds.has(reqId)) return;
    handledReqIds.add(reqId);
    if (handledReqIds.size > 200) {
      let n = 0;
      for (const key of handledReqIds) {
        handledReqIds.delete(key);
        if (++n >= 100) break;
      }
    }
    const run = msg.action === 'refresh' ? refresh : statusOnly;
    run()
      .then((data) => { channel.postMessage({ type: 'fx-status', reqId, data }); })
      .catch((e) => { channel.postMessage({ type: 'fx-status', reqId, data: { error: messageOf(e) } }); });
  }
};

cindy.onHostMessage(async function (msg) {
  if (msg.type === 'tool-call' && msg.tool === 'node_echo') {
    const response = await cindy.node.request({
      method: 'echo',
      params: { text: String(msg.args.text || '') }
    });
    if (!response.ok) {
      await cindy.send({
        type: 'tool-result', callId: msg.callId, ok: false,
        errorCode: 'NODE_REQUEST_FAILED', message: response.message
      });
      return;
    }
    await cindy.send({
      type: 'tool-result', callId: msg.callId, ok: true,
      result: response.result
    });
    return;
  }
  if (msg.type === 'harnesses-refresh-requested') {
    refresh().catch((e) => log('refresh failed:', messageOf(e)));
  }
});

refresh().catch((e) => log('initial refresh failed:', messageOf(e)));
