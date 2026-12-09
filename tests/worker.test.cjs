'use strict';

// Worker RPC tests: drive node/worker.cjs over stdio against the fake fx.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { WORKER, makeFakeFx, makeBootstrapLoader, runProcess, startWorker, readMarker } = require('./helpers.cjs');

test('worker: echo round-trips text', async (t) => {
  const fake = makeFakeFx();
  const worker = startWorker({ FX_PATH: fake.fxPath });
  t.after(() => worker.stop());
  const res = await worker.request('echo', { text: 'hello fx' });
  assert.deepEqual(res.result, { text: 'hello fx' });
});

test('worker: detect finds the fake binary, version, and configured account', async (t) => {
  const fake = makeFakeFx();
  const worker = startWorker({ FX_PATH: fake.fxPath, FAKE_FX_AUTH_MODE: 'configured', FAKE_FX_MARKER: fake.marker });
  t.after(() => worker.stop());

  const detect = await worker.request('detect', {});
  assert.equal(detect.result.installed, true);
  assert.equal(detect.result.version, '0.0.19');
  // realpath may resolve symlinks (e.g. /var -> /private/var on macOS).
  assert.equal(detect.result.cliPath, fs.realpathSync(fake.fxPath));
  assert.equal(detect.result.account.loggedIn, true);
  assert.equal(detect.result.account.name, 'magpie');
  assert.equal(detect.result.account.plan, 'configured provider');

  const account = await worker.request('accountStatus', {});
  assert.equal(account.result.state, 'signed-in');
  assert.equal(account.result.identity.name, 'magpie');
  assert.equal(account.result.plan, 'configured provider');

  // Detection commands must not trigger self-upgrade.
  const invocations = readMarker(fake.marker);
  assert.ok(invocations.length >= 2);
  assert.ok(invocations.every((r) => r.FX_AUTO_UPGRADE === '0'), JSON.stringify(invocations));
});

// Regression: Cindy require()s the entry from its bootstrap, so the server
// must start on load even when `require.main !== module`.
test('worker: starts when loaded via require() like the Cindy bootstrap', async () => {
  const fake = makeFakeFx();
  const loader = makeBootstrapLoader();
  const res = await runProcess(process.execPath, [loader, WORKER], {
    env: { FX_PATH: fake.fxPath },
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'detect', params: {} }) + '\n',
  });
  const lines = res.stdout.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines[0].result.installed, true, 'stderr: ' + res.stderr);
});

test('worker: signed-out status maps to a signed-out account', async (t) => {
  const fake = makeFakeFx();
  const worker = startWorker({ FX_PATH: fake.fxPath, FAKE_FX_AUTH_MODE: 'signed-out' });
  t.after(() => worker.stop());

  const detect = await worker.request('detect', {});
  assert.equal(detect.result.installed, true);
  assert.equal(detect.result.account.loggedIn, false);

  const account = await worker.request('accountStatus', {});
  assert.deepEqual(account.result, { state: 'signed-out' });
});

test('worker: accountDir is passed to fx as FX_HOME', async (t) => {
  const fake = makeFakeFx();
  const worker = startWorker({ FX_PATH: fake.fxPath, FAKE_FX_MARKER: fake.marker });
  t.after(() => worker.stop());

  const accountDir = fs.mkdtempSync('/tmp/fx-account-');
  const account = await worker.request('accountStatus', { accountDir });
  assert.equal(account.result.state, 'signed-in');
  const invocations = readMarker(fake.marker);
  assert.ok(
    invocations.some((r) => r.FX_HOME === accountDir),
    'expected an invocation with FX_HOME=' + accountDir + ', got ' + JSON.stringify(invocations),
  );
});

test('worker: probeModels reads models and modes from the ACP session', async (t) => {
  const fake = makeFakeFx();
  const worker = startWorker({ FX_PATH: fake.fxPath });
  t.after(() => worker.stop());

  const probe = await worker.request('probeModels', {});
  assert.deepEqual(probe.result.models, [
    { id: 'test/model-a', name: 'Model A' },
    { id: 'test/model-b', name: 'Model B' },
  ]);
  assert.deepEqual(probe.result.modes, ['auto', 'ask', 'full-access']);
  assert.equal(probe.result.currentMode, 'auto');
});

test('worker: probeModels attaches Cindy efforts from fx models ls', async (t) => {
  const fake = makeFakeFx();
  const worker = startWorker({ FX_PATH: fake.fxPath, FAKE_FX_MODELS_LS: '1' });
  t.after(() => worker.stop());

  const probe = await worker.request('probeModels', {});
  // auto/none/bogus are filtered out; only Cindy tiers survive.
  assert.deepEqual(probe.result.models, [
    { id: 'test/model-a', name: 'Model A', efforts: ['low', 'high'] },
    { id: 'test/model-b', name: 'Model B', efforts: ['medium'] },
  ]);
});

test('worker: probeModels fails cleanly when fx ACP rejects initialize (signed out)', async (t) => {
  const fake = makeFakeFx();
  const worker = startWorker({ FX_PATH: fake.fxPath, FAKE_FX_ACP_AUTH_FAIL: '1' });
  t.after(() => worker.stop());

  const probe = await worker.request('probeModels', {});
  assert.ok(probe.error, 'expected an RPC error, got ' + JSON.stringify(probe));
  assert.match(probe.error.message, /sign in/);
});

test('worker: usage maps the AI Gateway budget window', async (t) => {
  const fake = makeFakeFx();
  const worker = startWorker({ FX_PATH: fake.fxPath, FAKE_FX_USAGE_MODE: 'budget' });
  t.after(() => worker.stop());

  const res = await worker.request('usage', {});
  assert.equal(res.result.updatedAt, 1700000000000);
  assert.equal(res.result.windows.length, 1);
  assert.equal(res.result.windows[0].label, 'Weekly');
  assert.equal(res.result.windows[0].remainingPercent, 75);
});

test('worker: usage maps Codex windows', async (t) => {
  const fake = makeFakeFx();
  const worker = startWorker({ FX_PATH: fake.fxPath, FAKE_FX_USAGE_MODE: 'codex' });
  t.after(() => worker.stop());

  const res = await worker.request('usage', {});
  assert.equal(res.result.windows.length, 2);
  assert.equal(res.result.windows[0].remainingPercent, 58);
  assert.equal(res.result.windows[1].remainingPercent, 81.5);
});

test('worker: usage is null when the provider reports none', async (t) => {
  const fake = makeFakeFx();
  const worker = startWorker({ FX_PATH: fake.fxPath, FAKE_FX_USAGE_MODE: 'unavailable' });
  t.after(() => worker.stop());

  const res = await worker.request('usage', {});
  assert.equal(res.result, null);
});

test('worker: unknown method returns -32601', async (t) => {
  const fake = makeFakeFx();
  const worker = startWorker({ FX_PATH: fake.fxPath });
  t.after(() => worker.stop());

  const res = await worker.request('noSuchMethod', {});
  assert.equal(res.error.code, -32601);
});

test('worker: detect reports not-installed when no fx can be found', async (t) => {
  // Skip on machines with a system-wide fx in a well-known location, which
  // the empty HOME/PATH below cannot hide.
  for (const p of ['/usr/local/bin/fx', '/opt/homebrew/bin/fx']) {
    if (fs.existsSync(p)) {
      t.skip('system fx present at ' + p);
      return;
    }
  }
  const fake = makeFakeFx(); // only used for its empty temp home
  const worker = startWorker({ FX_PATH: '/nonexistent/fx', PATH: '/nonexistent', HOME: fake.dir });
  t.after(() => worker.stop());

  const detect = await worker.request('detect', {});
  assert.deepEqual(detect.result, { installed: false });
});
