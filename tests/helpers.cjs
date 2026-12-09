'use strict';

// Shared test helpers: materialize the fake fx binary and drive the
// bridge / worker as child processes.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const ROOT = path.join(__dirname, '..');
const BRIDGE = path.join(ROOT, 'fx-acp.cjs');
const WORKER = path.join(ROOT, 'node', 'worker.cjs');

// Copy tests/fake-fx.cjs into a fresh temp dir as an executable named `fx`.
function makeFakeFx() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-plugin-test-'));
  const fxPath = path.join(dir, 'fx');
  fs.copyFileSync(path.join(__dirname, 'fake-fx.cjs'), fxPath);
  fs.chmodSync(fxPath, 0o755);
  const marker = path.join(dir, 'invocations.jsonl');
  return { dir, fxPath, marker };
}

// Run a process to completion, feeding `input` to stdin then closing it.
function runProcess(cmd, args, opts) {
  const options = opts || {};
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: Object.assign({}, process.env, options.env || {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
    }, options.timeoutMs || 15000);
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (options.input) child.stdin.write(options.input);
    child.stdin.end();
  });
}

// Mimic Cindy's bootstrap: it forks its own worker script, which sets
// process.argv[1] to the entry path and then require()s the entry. Entries
// must therefore start on load without a `require.main === module` guard.
function makeBootstrapLoader() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-plugin-loader-'));
  const loader = path.join(dir, 'loader.cjs');
  fs.writeFileSync(
    loader,
    'const entry = process.argv[2];\nprocess.argv = [process.execPath, entry];\nrequire(entry);\n',
  );
  return loader;
}

function parseLines(text) {
  return text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
}

function readMarker(marker) {
  if (!fs.existsSync(marker)) return [];
  return fs.readFileSync(marker, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

// Start the worker and expose a small JSON-RPC client over its stdio.
function startWorker(env) {
  const child = spawn(process.execPath, [WORKER], {
    env: Object.assign({}, process.env, env || {}),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      entry(msg);
    }
  });
  let nextId = 1;
  return {
    child,
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('worker request timed out: ' + method)), 20000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
      });
    },
    stop() {
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
    },
  };
}

module.exports = { ROOT, BRIDGE, WORKER, makeFakeFx, makeBootstrapLoader, runProcess, parseLines, readMarker, startWorker };
