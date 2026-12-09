'use strict';

// Pure-function tests: usage/account mapping (worker) and ACP error
// classification (bridge). No processes, no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Pure helpers live in the *-lib modules so tests can require them without
// starting the bridge/worker entries (which now start unconditionally on
// load, matching how Cindy loads them via require()).
const worker = require('../node/worker-lib.cjs');
const bridge = require('../fx-acp-lib.cjs');

// ---- mapUsageSnapshot ----

test('usage: unavailable status maps to null', () => {
  const out = worker.mapUsageSnapshot({
    status: 'unavailable', reason: 'unsupported_provider', budget: null, codex: null, grok: null,
  });
  assert.equal(out, null);
});

test('usage: failed status maps to null', () => {
  const out = worker.mapUsageSnapshot({ status: 'failed', budget: { limit: 100, spent: 1, period: 'daily' } });
  assert.equal(out, null);
});

test('usage: AI Gateway budget becomes a remaining-percent window', () => {
  const out = worker.mapUsageSnapshot({
    status: 'ready',
    fetched_at_ms: 1700000000000,
    budget: { limit: 100, spent: 25, period: 'weekly' },
    codex: null,
    grok: null,
  }, 999);
  assert.equal(out.updatedAt, 1700000000000);
  assert.deepEqual(out.balances, []);
  assert.equal(out.windows.length, 1);
  assert.equal(out.windows[0].label, 'Weekly');
  assert.equal(out.windows[0].remainingPercent, 75);
  assert.equal(out.windows[0].windowMinutes, 10080);
});

test('usage: budget over limit clamps at zero and monthly has no fixed minutes', () => {
  const out = worker.mapUsageSnapshot({
    status: 'ready',
    budget: { limit: 50, spent: 75, period: 'monthly' },
  }, 1234);
  assert.equal(out.updatedAt, 1234); // fetched_at_ms absent -> caller clock
  assert.equal(out.windows[0].remainingPercent, 0);
  assert.equal(out.windows[0].label, 'Monthly');
  assert.equal('windowMinutes' in out.windows[0], false);
});

test('usage: Codex limit windows map with minutes and reset time', () => {
  const out = worker.mapUsageSnapshot({
    status: 'ready',
    fetched_at_ms: 1700000000000,
    budget: null,
    codex: {
      plan: 'plus',
      limits: [{
        name: 'Codex',
        primary: { used_percent: 42, window_seconds: 18000, resets_at_ms: 1700003600000 },
        secondary: { used_percent: 18.5, window_seconds: 604800, resets_at_ms: null },
      }],
    },
    grok: null,
  });
  assert.equal(out.windows.length, 2);
  assert.deepEqual(out.windows[0], {
    label: 'Codex', remainingPercent: 58, resetsAt: 1700003600000, windowMinutes: 300,
  });
  assert.equal(out.windows[1].remainingPercent, 81.5);
  assert.equal(out.windows[1].windowMinutes, 10080);
  assert.equal('resetsAt' in out.windows[1], false);
});

test('usage: Grok allowance window plus prepaid credits balance', () => {
  const out = worker.mapUsageSnapshot({
    status: 'ready',
    fetched_at_ms: 1700000000000,
    budget: null,
    codex: null,
    grok: { used_percent: 40, period: 'weekly', resets_at_ms: 1700100000000, prepaid_cents: 12345 },
  });
  assert.equal(out.windows.length, 1);
  assert.equal(out.windows[0].label, 'Weekly');
  assert.equal(out.windows[0].remainingPercent, 60);
  assert.equal(out.windows[0].resetsAt, 1700100000000);
  assert.deepEqual(out.balances, [{ currency: 'USD', amount: '123.45' }]);
});

test('usage: ready but nothing mappable maps to null', () => {
  const out = worker.mapUsageSnapshot({
    status: 'ready', budget: null, codex: null, grok: null,
    totals: { spend: 3.5, request_count: 4 },
  });
  assert.equal(out, null);
});

test('usage: malformed inputs map to null instead of throwing', () => {
  assert.equal(worker.mapUsageSnapshot(null), null);
  assert.equal(worker.mapUsageSnapshot('nope'), null);
  assert.equal(worker.mapUsageSnapshot({ status: 'ready', budget: { limit: 'x', spent: [] } }), null);
});

// ---- mapStatusToAccount ----

test('account: missing auth is signed-out', () => {
  assert.deepEqual(worker.mapStatusToAccount({ auth: 'missing' }), { state: 'signed-out' });
  assert.deepEqual(worker.mapStatusToAccount(null), { state: 'signed-out' });
  assert.deepEqual(worker.mapStatusToAccount({}), { state: 'signed-out' });
});

test('account: configured provider shows provider name and auth label', () => {
  const out = worker.mapStatusToAccount({
    auth: 'configured provider',
    connected_providers: ['magpie'],
    model_source: 'magpie',
  });
  assert.equal(out.state, 'signed-in');
  assert.equal(out.identity.name, 'magpie');
  assert.equal(out.plan, 'configured provider');
});

test('account: gateway sign-in prefers the team name', () => {
  const out = worker.mapStatusToAccount({ auth: 'fx login', team: 'Acme Team' });
  assert.equal(out.state, 'signed-in');
  assert.equal(out.identity.name, 'Acme Team');
  assert.equal(out.plan, 'fx login');
});

test('account: detect account mirrors loggedIn plus name/plan/model', () => {
  const out = worker.mapStatusToDetectAccount({
    auth: 'configured provider', connected_providers: ['magpie'], model: 'test/model-a',
  });
  assert.deepEqual(out, { loggedIn: true, name: 'magpie', plan: 'configured provider', auth: 'configured provider', model: 'test/model-a' });
  assert.deepEqual(worker.mapStatusToDetectAccount({ auth: 'missing' }), { loggedIn: false });
});

// ---- parseSessionNewResult ----

test('probe parsing: fx configOptions model and mode lists', () => {
  const out = worker.parseSessionNewResult({
    sessionId: 's1',
    configOptions: [
      { id: 'model', options: [{ value: 'a/1', name: 'One' }, { value: 'a/2', name: 'Two' }] },
      { id: 'mode', options: [{ value: 'auto' }, { value: 'ask' }] },
    ],
    modes: { availableModes: [{ id: 'auto' }, { id: 'ask' }, { id: 'full-access' }] },
  });
  assert.deepEqual(out.models, [{ id: 'a/1', name: 'One' }, { id: 'a/2', name: 'Two' }]);
  assert.deepEqual(out.modes, ['auto', 'ask', 'full-access']);
});

test('probe parsing: standard ACP availableModels fallback', () => {
  const out = worker.parseSessionNewResult({
    models: { availableModels: [{ modelId: 'm1', name: 'M1', description: 'desc' }] },
    modes: { availableModes: ['default'] },
  });
  assert.deepEqual(out.models, [{ id: 'm1', name: 'M1', description: 'desc' }]);
  assert.deepEqual(out.modes, ['default']);
});

test('probe parsing: empty result falls back to default modes and dedupes models', () => {
  const out = worker.parseSessionNewResult({
    configOptions: [{ id: 'model', options: [{ value: 'x', name: 'X' }, { value: 'x', name: 'X again' }, { name: 'no id' }] }],
  });
  assert.deepEqual(out.models, [{ id: 'x', name: 'X' }]);
  assert.deepEqual(out.modes, ['auto', 'ask', 'full-access']);
  assert.deepEqual(worker.parseSessionNewResult(null), { models: [], modes: ['auto', 'ask', 'full-access'], currentMode: null });
});

test('probe parsing: publish cap is 200 and the current model stays first', () => {
  // Cindy rejects a PUT /harnesses entry with more than 200 models outright.
  const options = [];
  for (let i = 0; i < 250; i++) options.push({ value: 'm/' + i, name: 'M' + i });
  const out = worker.parseSessionNewResult({
    configOptions: [{ id: 'model', currentValue: 'm/249', options }],
    modes: { currentModeId: 'ask', availableModes: [{ id: 'auto' }, { id: 'ask' }] },
  });
  assert.equal(out.models.length, 200);
  assert.equal(out.models[0].id, 'm/249');
  assert.equal(out.currentMode, 'ask');
});

// ---- ACP error classification (bridge) ----

test('classify: fx signed-out message is auth-required', () => {
  const msg = 'fx needs access to Vercel AI Gateway. Run fx login to sign in, fx login vercel --api-key to use an API key, or set AI_GATEWAY_API_KEY.';
  assert.equal(bridge.classifyAcpError({ message: msg }), 'auth-required');
});

test('classify: quota and rate-limit messages', () => {
  assert.equal(bridge.classifyAcpError({ message: 'Usage limit reached for this team' }), 'usage-limit');
  assert.equal(bridge.classifyAcpError({ message: 'HTTP 429: too many requests' }), 'overloaded');
  assert.equal(bridge.classifyAcpError({ message: 'provider temporarily unavailable (503)' }), 'overloaded');
  assert.equal(bridge.classifyAcpError({ message: 'something else entirely' }), null);
  assert.equal(bridge.classifyAcpError({}), null);
  assert.equal(bridge.classifyAcpError(null), null);
});

test('inject: classified errors gain error.data._meta.cindy, preserving existing _meta', () => {
  const msg = {
    jsonrpc: '2.0', id: 7,
    error: { code: -32600, message: 'Run fx login to sign in', data: { _meta: { fx: { keep: true } }, resetsAt: 1700000000000 } },
  };
  const out = bridge.injectCindyErrorMeta(msg);
  assert.equal(out.error.data._meta.cindy.kind, 'auth-required');
  assert.equal(out.error.data._meta.cindy.resetsAt, 1700000000000);
  assert.deepEqual(out.error.data._meta.fx, { keep: true });
});

test('inject: unclassified errors return null (caller passes bytes through)', () => {
  const msg = { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid params' } };
  assert.equal(bridge.injectCindyErrorMeta(msg), null);
});

// ---- [context] notice chunks ----

function chunkMsg(text, sessionUpdate) {
  return {
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: 's', update: { sessionUpdate: sessionUpdate || 'agent_message_chunk', content: { type: 'text', text } } },
  };
}

test('context notices: standalone [context] chunks are notices', () => {
  assert.equal(bridge.isContextNoticeChunk(chunkMsg('[context] skill descriptions shortened: 14; source=compiled default\n')), true);
  assert.equal(bridge.isContextNoticeChunk(chunkMsg('[context] one\n[context] two\n')), true);
  // Batched notices separated by blank lines, padded with newlines, or with a
  // leading newline must still count as notices (fx varies the framing).
  assert.equal(bridge.isContextNoticeChunk(chunkMsg('[context] one\n\n[context] two\n')), true);
  assert.equal(bridge.isContextNoticeChunk(chunkMsg('\n[context] one\n\n[context] two\n\n')), true);
  assert.equal(bridge.isContextNoticeChunk(chunkMsg('  [context] padded  \n')), true);
  assert.equal(bridge.isContextNoticeChunk(chunkMsg('[context]')), true);
  assert.equal(bridge.isContextNoticeChunk(chunkMsg('pong')), false);
  assert.equal(bridge.isContextNoticeChunk(chunkMsg('[context] looks like one\nbut the answer continues')), false);
  assert.equal(bridge.isContextNoticeChunk(chunkMsg('\n[context] notice\n\nReal answer text')), false);
  assert.equal(bridge.isContextNoticeChunk(chunkMsg('[context] replayed', 'user_message_chunk')), false);
  assert.equal(bridge.isContextNoticeChunk(chunkMsg('\n\n')), false);
  assert.equal(bridge.isContextNoticeChunk({}), false);
  assert.equal(bridge.isContextNoticeChunk(null), false);
});

// ---- Steering translation ----

test('steering: declareSteering adds top-level _meta only for fx steering caps', () => {
  const msg = { id: 1, result: { agentCapabilities: { _meta: { fx: { steering: true } } }, agentInfo: { name: 'fx' } } };
  assert.equal(bridge.declareSteering(msg), true);
  assert.deepEqual(msg.result._meta.steering, { supported: true });

  const noSteer = { id: 1, result: { agentCapabilities: {} } };
  assert.equal(bridge.declareSteering(noSteer), false);
  assert.equal(noSteer.result._meta, undefined);
});

test('steering: request rewrites to an fx steer prompt', () => {
  const out = bridge.rewriteSteeringRequest({
    jsonrpc: '2.0', id: 9, method: '_session/steering',
    params: { sessionId: 's1', prompt: [{ type: 'text', text: 'wait, use the other file' }], _meta: { steering: { idleBehavior: 'promptRequired' } } },
  });
  assert.deepEqual(out, {
    jsonrpc: '2.0', id: 9, method: 'session/prompt',
    params: { sessionId: 's1', prompt: [{ type: 'text', text: 'wait, use the other file' }], _meta: { fx: { steer: true } } },
  });
  assert.equal(bridge.rewriteSteeringRequest({ id: 1, method: 'session/prompt', params: {} }), null);
  assert.equal(bridge.rewriteSteeringRequest({ id: 1, method: '_session/steering', params: {} }), null);
});

test('steering: fx responses map back to Cindy outcomes', () => {
  assert.deepEqual(
    bridge.mapSteeringResponse({ id: 9, result: { _meta: { fx: { steering: 'absorbed' } } } }),
    { outcome: 'injected' },
  );
  assert.deepEqual(
    bridge.mapSteeringResponse({ id: 9, result: { _meta: { fx: { steering: 'dropped' } } } }),
    { outcome: 'promptRequired', reason: 'noRunningTurn' },
  );
  assert.deepEqual(
    bridge.mapSteeringResponse({ id: 9, error: { code: -32600, message: 'no running turn' } }),
    { outcome: 'promptRequired', reason: 'noRunningTurn' },
  );
  assert.equal(bridge.mapSteeringResponse({ id: 9, error: { code: -32000, message: 'boom' } }), null);
  assert.equal(bridge.mapSteeringResponse({ id: 9, result: { stopReason: 'end_turn' } }), null);
});

// ---- Efforts ----

test('efforts: filter keeps only Cindy tiers, attach joins by model id', () => {
  assert.deepEqual(worker.filterCindyEfforts(['auto', 'none', 'low', 'high', 'low', 42]), ['low', 'high']);
  assert.deepEqual(worker.filterCindyEfforts('low'), []);
  const models = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const out = worker.attachModelEfforts(models, { a: ['medium', 'bogus'], b: [] });
  assert.deepEqual(out, [{ id: 'a', efforts: ['medium'] }, { id: 'b' }, { id: 'c' }]);
});

// ---- fx binary location ----

test('locateFx: FX_PATH directory wins, then PATH entries', () => {
  if (process.platform === 'win32') return; // executable-bit semantics differ
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-locate-'));
  const bin = path.join(dir, 'fx');
  fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(bin, 0o755);

  const viaOverride = worker.locateFx({ FX_PATH: dir, PATH: '' });
  assert.equal(viaOverride.source, 'FX_PATH');
  assert.equal(viaOverride.fxPath, fs.realpathSync(bin));

  const viaPath = bridge.locateFx({ PATH: dir });
  assert.equal(viaPath.source, 'PATH');
  assert.equal(viaPath.fxPath, fs.realpathSync(bin));

  const viaFile = worker.locateFx({ FX_PATH: bin, PATH: '' });
  assert.equal(viaFile.fxPath, fs.realpathSync(bin));
});

// ---- Argument parsing ----

test('parseArgs: space and equals forms, explicit false disables remote flag', () => {
  assert.deepEqual(
    bridge.parseArgs(['--cindy-account-dir', '/tmp/a', '--cindy-remote-workspace']),
    { accountDir: '/tmp/a', remoteWorkspace: true, guestWorkspace: false },
  );
  assert.deepEqual(
    bridge.parseArgs(['--cindy-account-dir=/tmp/b', '--cindy-guest-workspace=false']),
    { accountDir: '/tmp/b', remoteWorkspace: false, guestWorkspace: false },
  );
  assert.deepEqual(
    bridge.parseArgs(['--cindy-remote-workspace=0']),
    { accountDir: null, remoteWorkspace: false, guestWorkspace: false },
  );
});
