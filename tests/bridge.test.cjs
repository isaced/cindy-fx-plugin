'use strict';

// Bridge tests: drive fx-acp.cjs as a child process against the fake fx,
// checking forwarding, error injection, tail flushing, account dir, and
// fail-closed remote/guest handling.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { BRIDGE, makeFakeFx, makeBootstrapLoader, runProcess, parseLines, readMarker } = require('./helpers.cjs');

function acpInput(lines) {
  return lines.map((o) => JSON.stringify(o)).join('\n') + '\n';
}

const HANDSHAKE = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
  { jsonrpc: '2.0', method: 'initialized', params: {} },
  { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } },
];

test('bridge: forwards initialize/session/new/prompt and exits 0', async () => {
  const fake = makeFakeFx();
  const input = acpInput([
    ...HANDSHAKE,
    { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'fake-session', prompt: [{ type: 'text', text: 'ping' }] } },
  ]);
  const res = await runProcess(process.execPath, [BRIDGE], {
    env: { FX_PATH: fake.fxPath, FAKE_FX_MARKER: fake.marker },
    input,
  });
  assert.equal(res.code, 0, 'stderr: ' + res.stderr);
  assert.match(res.stderr, /using fx:/);

  const lines = parseLines(res.stdout);
  const byId = new Map(lines.filter((m) => m.id !== undefined).map((m) => [m.id, m]));
  assert.equal(byId.get(1).result.agentInfo.name, 'fx');
  assert.equal(byId.get(2).result.sessionId, 'fake-session');
  assert.equal(byId.get(3).result.stopReason, 'end_turn');

  const chunk = lines.find((m) => m.method === 'session/update');
  assert.equal(chunk.params.update.content.text, 'pong');

  // The fake must have been spawned as `fx acp`.
  const invocations = readMarker(fake.marker);
  assert.ok(invocations.some((r) => r.argv[0] === 'acp'), JSON.stringify(invocations));
});

// Regression: Cindy require()s the entry from its bootstrap, so the bridge
// must start on load even when `require.main !== module`.
test('bridge: starts when loaded via require() like the Cindy bootstrap', async () => {
  const fake = makeFakeFx();
  const loader = makeBootstrapLoader();
  const res = await runProcess(process.execPath, [loader, BRIDGE], {
    env: { FX_PATH: fake.fxPath, FAKE_FX_MARKER: fake.marker },
    input: acpInput([HANDSHAKE[0]]),
  });
  assert.equal(res.code, 0, 'stderr: ' + res.stderr);
  const lines = parseLines(res.stdout);
  assert.equal(lines[0].result.agentInfo.name, 'fx');
  const invocations = readMarker(fake.marker);
  assert.ok(invocations.some((r) => r.argv[0] === 'acp'), JSON.stringify(invocations));
});

test('bridge: initialize response declares top-level steering support', async () => {
  const fake = makeFakeFx();
  const res = await runProcess(process.execPath, [BRIDGE], {
    env: { FX_PATH: fake.fxPath },
    input: acpInput([HANDSHAKE[0]]),
  });
  assert.equal(res.code, 0, 'stderr: ' + res.stderr);
  const lines = parseLines(res.stdout);
  assert.deepEqual(lines[0].result._meta.steering, { supported: true });
  // The fx capability block itself is preserved.
  assert.equal(lines[0].result.agentCapabilities._meta.fx.steering, true);
});

test('bridge: _session/steering is translated to an fx steer prompt (absorbed)', async () => {
  const fake = makeFakeFx();
  const input = acpInput([
    ...HANDSHAKE,
    { jsonrpc: '2.0', id: 9, method: '_session/steering', params: { sessionId: 'fake-session', prompt: [{ type: 'text', text: 'steer this way' }] } },
  ]);
  const res = await runProcess(process.execPath, [BRIDGE], {
    env: { FX_PATH: fake.fxPath, FAKE_FX_MARKER: fake.marker },
    input,
  });
  assert.equal(res.code, 0, 'stderr: ' + res.stderr);
  const lines = parseLines(res.stdout);
  const steerRes = lines.find((m) => m.id === 9);
  assert.deepEqual(steerRes.result, { outcome: 'injected' });
  const invocations = readMarker(fake.marker);
  assert.ok(invocations.some((r) => r.steer === true), JSON.stringify(invocations));
});

test('bridge: dropped steering maps to promptRequired', async () => {
  const fake = makeFakeFx();
  const input = acpInput([
    ...HANDSHAKE,
    { jsonrpc: '2.0', id: 9, method: '_session/steering', params: { sessionId: 'fake-session', prompt: [{ type: 'text', text: 'steer this way' }] } },
  ]);
  const res = await runProcess(process.execPath, [BRIDGE], {
    env: { FX_PATH: fake.fxPath, FAKE_FX_STEER: 'dropped' },
    input,
  });
  assert.equal(res.code, 0, 'stderr: ' + res.stderr);
  const lines = parseLines(res.stdout);
  const steerRes = lines.find((m) => m.id === 9);
  assert.deepEqual(steerRes.result, { outcome: 'promptRequired', reason: 'noRunningTurn' });
});

test('bridge: [context] notice chunks are dropped, real output passes', async () => {
  const fake = makeFakeFx();
  const input = acpInput([
    ...HANDSHAKE,
    { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'fake-session', prompt: [{ type: 'text', text: 'ping' }] } },
  ]);
  const res = await runProcess(process.execPath, [BRIDGE], {
    env: { FX_PATH: fake.fxPath, FAKE_FX_CONTEXT_CHUNK: '1' },
    input,
  });
  assert.equal(res.code, 0, 'stderr: ' + res.stderr);
  assert.ok(!res.stdout.includes('[context]'), 'expected no [context] text in: ' + res.stdout.slice(-400));
  assert.ok(res.stdout.includes('pong'), 'expected pong in output');
  assert.match(res.stderr, /dropped \[context\] notice chunk/);
});

test('bridge: classified prompt errors gain _meta.cindy, others pass through', async () => {
  const fake = makeFakeFx();
  const input = acpInput([
    ...HANDSHAKE,
    { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'fake-session', prompt: [{ type: 'text', text: 'ping' }] } },
  ]);
  const res = await runProcess(process.execPath, [BRIDGE], {
    env: {
      FX_PATH: fake.fxPath,
      FAKE_FX_PROMPT_ERROR: 'quota exhausted: usage limit reached',
    },
    input,
  });
  assert.equal(res.code, 0, 'stderr: ' + res.stderr);
  const lines = parseLines(res.stdout);
  const promptRes = lines.find((m) => m.id === 3);
  assert.equal(promptRes.error.data._meta.cindy.kind, 'usage-limit');
});

test('bridge: signed-out initialize error is classified auth-required', async () => {
  const fake = makeFakeFx();
  const input = acpInput([HANDSHAKE[0]]);
  const res = await runProcess(process.execPath, [BRIDGE], {
    env: { FX_PATH: fake.fxPath, FAKE_FX_ACP_AUTH_FAIL: '1' },
    input,
  });
  const lines = parseLines(res.stdout);
  assert.equal(lines[0].error.code, -32600);
  assert.equal(lines[0].error.data._meta.cindy.kind, 'auth-required');
});

test('bridge: unterminated tail line from fx is flushed on exit', async () => {
  const fake = makeFakeFx();
  const res = await runProcess(process.execPath, [BRIDGE], {
    env: { FX_PATH: fake.fxPath, FAKE_FX_PARTIAL_TAIL: '1' },
    input: acpInput([HANDSHAKE[0]]),
  });
  assert.equal(res.code, 0, 'stderr: ' + res.stderr);
  assert.ok(
    res.stdout.endsWith('{"jsonrpc":"2.0","method":"fake/tail"}'),
    'expected stdout to end with the unterminated tail, got: ' + JSON.stringify(res.stdout.slice(-120)),
  );
});

test('bridge: --cindy-account-dir reaches fx as FX_HOME for that process only', async () => {
  const fake = makeFakeFx();
  const accountDir = fs.mkdtempSync(path.join(fake.dir, 'account-'));
  const res = await runProcess(process.execPath, [BRIDGE, '--cindy-account-dir', accountDir], {
    env: { FX_PATH: fake.fxPath, FAKE_FX_MARKER: fake.marker },
    input: acpInput([HANDSHAKE[0]]),
  });
  assert.equal(res.code, 0, 'stderr: ' + res.stderr);
  const invocations = readMarker(fake.marker);
  assert.ok(
    invocations.some((r) => r.argv[0] === 'acp' && r.FX_HOME === accountDir),
    'expected FX_HOME=' + accountDir + ', got ' + JSON.stringify(invocations),
  );
});

test('bridge: missing --cindy-account-dir directory exits 1 without spawning fx', async () => {
  const fake = makeFakeFx();
  const res = await runProcess(process.execPath, [BRIDGE, '--cindy-account-dir', '/nonexistent/fx-account'], {
    env: { FX_PATH: fake.fxPath, FAKE_FX_MARKER: fake.marker },
    input: '',
  });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /does not exist/);
  assert.deepEqual(readMarker(fake.marker), []);
});

test('bridge: remote workspace fails closed without spawning fx', async () => {
  const fake = makeFakeFx();
  const res = await runProcess(process.execPath, [BRIDGE, '--cindy-remote-workspace'], {
    env: { FX_PATH: fake.fxPath, FAKE_FX_MARKER: fake.marker },
    input: '',
  });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /remote workspaces are not supported/);
  assert.match(res.stderr, /built-in tools/);
  assert.deepEqual(readMarker(fake.marker), []);
});

test('bridge: guest workspace fails closed without spawning fx', async () => {
  const fake = makeFakeFx();
  const res = await runProcess(process.execPath, [BRIDGE, '--cindy-guest-workspace=true'], {
    env: { FX_PATH: fake.fxPath, FAKE_FX_MARKER: fake.marker },
    input: '',
  });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /guest workspaces are not supported/);
  assert.deepEqual(readMarker(fake.marker), []);
});

test('bridge: missing fx binary exits 1 and prints install guidance', async () => {
  const res = await runProcess(process.execPath, [BRIDGE], {
    env: { FX_PATH: '/nonexistent/fx', PATH: '/nonexistent', HOME: '/nonexistent-home' },
    input: '',
  });
  // Well-known system locations may still provide a real fx on some
  // machines; only assert the failure path when none exists there.
  const systemFx = ['/usr/local/bin/fx', '/opt/homebrew/bin/fx'].some((p) => fs.existsSync(p));
  if (systemFx) return;
  assert.equal(res.code, 1);
  assert.match(res.stderr, /fx binary not found/);
  assert.match(res.stderr, /setup\.sh/);
});
