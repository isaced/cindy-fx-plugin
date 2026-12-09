// fx-harness settings page logic (external script: CSP blocks inline <script>).
// Asks the brain (main.js) over BroadcastChannel to run
// detect / accountStatus / refresh-and-publish.

const HARNESS_ID = 'fx';
const PLUGIN_ID = 'fx-acp';
const CHANNEL_NAME = 'fx-harness';
const REQUEST_TIMEOUT_MS = 45000;
const RETRY_INTERVAL_MS = 1200;
const HINT_DEFAULT = 'Account, usage, and model toggles are managed in Cindy Settings → Model Providers → fx.';

const $ = (id) => document.getElementById(id);
const channel = new BroadcastChannel(CHANNEL_NAME);
let pending = null;

function setRefreshing(on) {
  const button = $('refresh');
  button.disabled = on;
  button.textContent = on ? 'Detecting…' : 'Refresh status';
}

function clearPending() {
  if (!pending) return;
  clearInterval(pending.timer);
  clearTimeout(pending.deadline);
  pending = null;
  setRefreshing(false);
}

function requestStatus(action) {
  if (pending) return;
  const reqId = 'r' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  pending = { reqId, action };
  setRefreshing(true);
  const post = () => {
    if (!pending || pending.reqId !== reqId) return;
    try { channel.postMessage({ type: 'fx-request', reqId, action }); } catch {}
  };
  post();
  pending.timer = setInterval(post, RETRY_INTERVAL_MS);
  pending.deadline = setTimeout(() => {
    clearPending();
    showLine('The plugin backend did not respond. Please try again later.', true);
  }, REQUEST_TIMEOUT_MS);
}

channel.onmessage = (event) => {
  const msg = event.data;
  if (!msg || msg.type !== 'fx-status' || !msg.data) return;
  if (pending && msg.reqId === pending.reqId) clearPending();
  render(msg.data);
};

function showLine(text, warn) {
  const el = $('statusLine');
  el.hidden = !text;
  el.textContent = text || '';
  el.classList.toggle('warn', !!warn);
}

function badge(text, ok) {
  const span = document.createElement('span');
  span.className = 'badge ' + (ok ? 'ok' : 'bad');
  span.textContent = text;
  return span;
}

function setInstall(state, version, cliPath) {
  const el = $('install');
  el.textContent = '';
  if (state === 'ok') {
    el.appendChild(badge('Installed', true));
    el.appendChild(document.createTextNode(' '));
    if (version) {
      el.appendChild(document.createTextNode('version ' + version));
    } else {
      const m = document.createElement('span');
      m.className = 'muted';
      m.textContent = 'version unknown';
      el.appendChild(m);
    }
    $('rowInstall').hidden = true;
    const pathRow = $('rowPath');
    if (cliPath) {
      pathRow.hidden = false;
      $('cliPath').textContent = cliPath;
    } else {
      pathRow.hidden = true;
    }
  } else if (state === 'bad') {
    el.appendChild(badge('Not installed', false));
    $('rowInstall').hidden = false;
    $('rowPath').hidden = true;
  } else if (state === 'error') {
    el.appendChild(badge('Detection failed', false));
    $('rowInstall').hidden = true;
    $('rowPath').hidden = true;
  } else {
    const m = document.createElement('span');
    m.className = 'muted';
    m.textContent = 'Detecting…';
    el.appendChild(m);
    $('rowInstall').hidden = true;
    $('rowPath').hidden = true;
  }
}

function formatResetDate(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatWindowMinutes(min) {
  const hours = min / 60;
  const text = Number.isInteger(hours) ? String(hours) : String(Math.round(hours * 10) / 10);
  return text + '-hour window';
}

// Render a worker usage snapshot as one line of text; return null when there
// is nothing to show (the whole row then stays hidden).
function formatUsage(data) {
  const usage = data.usage;
  if (!usage || typeof usage !== 'object') return null;
  const items = [];
  const windows = Array.isArray(usage.windows) ? usage.windows : [];
  for (const w of windows) {
    if (!w || typeof w !== 'object') continue;
    const pct = Number(w.remainingPercent);
    if (!Number.isFinite(pct)) continue;
    let text = String(w.label || 'Usage') + ' ' + Math.round(pct) + '% remaining';
    if (w.resetsAt !== undefined && w.resetsAt !== null && w.resetsAt !== '') {
      const reset = formatResetDate(Number(w.resetsAt));
      if (reset) text += ' · resets ' + reset;
    }
    const minutes = Number(w.windowMinutes);
    if (Number.isFinite(minutes) && minutes > 0) {
      text += ' (' + formatWindowMinutes(minutes) + ')';
    }
    items.push(text);
  }
  const balances = Array.isArray(usage.balances) ? usage.balances : [];
  for (const b of balances) {
    if (!b || typeof b !== 'object') continue;
    if (b.amount === undefined || b.amount === null || b.amount === '') continue;
    items.push(String(b.amount) + (b.currency ? ' ' + String(b.currency) : ''));
  }
  return items.length ? items.join('; ') : null;
}

function render(data) {
  const detect = data.detect || null;
  const account = data.account || null;
  const models = Array.isArray(data.models) ? data.models : null;

  if (detect && detect.detectError) setInstall('error');
  else if (detect && detect.installed) setInstall('ok', detect.version, detect.cliPath);
  else if (detect) setInstall('bad');
  else setInstall('unknown');

  const showAccount = !!(detect && detect.installed && !detect.detectError);
  const rowAccount = $('rowAccount');
  const rowLogin = $('rowLogin');
  if (showAccount && account && account.state === 'signed-in') {
    const identity = account.identity || {};
    const who = [identity.name, identity.email].filter(Boolean).join(' · ') || 'Signed in';
    rowAccount.hidden = false;
    $('account').textContent = account.plan ? who + ' (' + account.plan + ')' : who;
    rowLogin.hidden = true;
  } else if (showAccount && account && account.state === 'signed-out') {
    rowAccount.hidden = false;
    $('account').textContent = 'Not signed in';
    rowLogin.hidden = false;
  } else if (showAccount) {
    rowAccount.hidden = false;
    $('account').textContent = 'Sign-in state unknown';
    rowLogin.hidden = true;
  } else {
    rowAccount.hidden = true;
    rowLogin.hidden = true;
  }

  if (showAccount && models) {
    $('rowModels').hidden = false;
    $('models').textContent = models.length ? String(models.length) : 'none reported yet';
  } else {
    $('rowModels').hidden = true;
  }

  // Usage row stays hidden while the worker has no mappable snapshot.
  const usageText = formatUsage(data);
  const rowUsage = $('rowUsage');
  if (usageText) {
    rowUsage.hidden = false;
    $('usage').textContent = usageText;
  } else {
    rowUsage.hidden = true;
  }

  const parts = [];
  if (detect && detect.detectError) parts.push('Detection failed: ' + detect.detectError);
  if (data.error) parts.push('Error: ' + data.error);
  if (data.updatedAt) parts.push('Last checked ' + new Date(data.updatedAt).toLocaleTimeString());
  showLine(parts.join(' · '), !!(detect && detect.detectError) || !!data.error);

  // Hint: when signed out, say both next steps at once (terminal sign-in plus
  // where the engine is managed); otherwise restore the default text.
  const hint = $('hint');
  hint.classList.remove('warn');
  if (showAccount && account && account.state === 'signed-out') {
    hint.textContent = 'Run `fx login` in a terminal to sign in (or `fx login vercel --api-key` / set AI_GATEWAY_API_KEY for API-key providers), then refresh. The engine and account are managed in Cindy Settings → Model Providers → fx.';
  } else {
    hint.textContent = HINT_DEFAULT;
  }
}

async function paintCached() {
  try {
    const res = await fetch('/harnesses');
    if (!res.ok) return;
    const body = await res.json();
    const list = body && Array.isArray(body.harnesses) ? body.harnesses : [];
    const entry = list.find((h) => h && h.id === HARNESS_ID);
    if (!entry) return;
    if (entry.available) setInstall('ok', entry.version);
    else setInstall('bad');
  } catch {}
}

async function probeOpenSettingsSupport() {
  try {
    const res = await fetch('/harnesses/open-settings');
    if (res.status === 404) $('openSettings').hidden = true; // old/mobile/remote: hide the button, keep the text hint
  } catch {}
}

async function wakeBackend() {
  try { await fetch('cindy-ghost://' + PLUGIN_ID + '/wake'); } catch {}
}

$('refresh').addEventListener('click', () => { requestStatus('refresh'); });

$('openSettings').addEventListener('click', async () => {
  const hint = $('hint');
  try {
    const res = await fetch('/harnesses/open-settings', {
      method: 'POST',
      body: JSON.stringify({ id: HARNESS_ID }),
    });
    if (res.ok) {
      hint.classList.remove('warn');
      hint.textContent = 'Opened fx in Settings → Model Providers.';
      return;
    }
  } catch {}
  hint.classList.add('warn');
  hint.textContent = 'Could not open it automatically. Go to Cindy Settings → Model Providers and choose fx.';
});

(async () => {
  await paintCached();
  probeOpenSettingsSupport();
  await wakeBackend();
  requestStatus('status');
})();
