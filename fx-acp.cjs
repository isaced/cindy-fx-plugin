#!/usr/bin/env node
// fx-acp.cjs -- ACP entry point for the fx harness (Cindy starts one process per task).
//
// Responsibilities: locate the locally installed `fx` binary, spawn `fx acp`,
// and forward the ACP JSON-RPC byte stream on stdin/stdout line by line. Lines
// pass through untouched except error responses that match a known class,
// which get `error.data._meta.cindy` injected (see fx-acp-lib.cjs). fx
// already presents tool calls unwrapped (real `name`, descriptive `title`,
// top-level `rawInput`, `_meta.fx.toolCall.mcp`), so no tool-call rewriting is
// needed here.
//
// Convention: stdout carries ACP bytes only; all logs go to stderr.
// Dependencies: node: built-ins only, no npm packages.
//
// IMPORTANT: Cindy loads harness entries via require() from its own
// bootstrap (utilityProcess forks the bootstrap, which then requires the
// entry), so `require.main === module` is FALSE here. main() must run
// unconditionally on load — do not guard it.
//
// Remote/guest workspaces: `fx acp` has no option to disable fx's built-in
// tools, so a remote task would run fx's file/shell tools against this
// computer instead of the remote workspace. Both modes therefore fail closed
// (exit 1) instead of starting an agent with built-in tools enabled, and
// main.js does not advertise `remoteWorkspace`.

'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  INSTALL_CMD,
  injectCindyErrorMeta,
  parseArgs,
  locateFx,
} = require('./fx-acp-lib.cjs');

const STDOUT_FLUSH_GRACE_MS = 100;
const STDOUT_DRAIN_FALLBACK_MS = 3000;
const NL = Buffer.from('\n', 'utf8');

function log(...parts) {
  process.stderr.write('[fx-acp] ' + parts.map(String).join(' ') + '\n');
}

function messageOf(err) {
  return String((err && err.message) || err || '');
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));

  // Cross-account guest workspaces are not supported in v1: fail before
  // starting anything.
  if (parsed.guestWorkspace) {
    log('--cindy-guest-workspace: cross-account guest workspaces are not supported by this plugin (v1)');
    process.exit(1);
  }

  // Same-account remote workspaces are also unsupported, for a different
  // reason: `fx acp` offers no switch to disable fx's built-in tools (unlike
  // some CLIs with a `--tools ""` style flag), so fx would operate on this
  // computer's files. Fail closed instead of running with built-in tools on.
  if (parsed.remoteWorkspace) {
    log('--cindy-remote-workspace: remote workspaces are not supported by this plugin: `fx acp` cannot disable its built-in tools, so fx would read and write files on this computer instead of the remote workspace');
    process.exit(1);
  }

  // --cindy-account-dir applies to this child process only (FX_HOME); it does
  // not fall back to the default fx profile.
  let accountDir = null;
  if (parsed.accountDir !== null) {
    if (!parsed.accountDir) {
      log('--cindy-account-dir requires an absolute directory path');
      process.exit(1);
    }
    accountDir = path.resolve(parsed.accountDir);
    let isDir = false;
    try {
      isDir = fs.statSync(accountDir).isDirectory();
    } catch {}
    if (!isDir) {
      log('--cindy-account-dir directory does not exist: ' + accountDir);
      process.exit(1);
    }
    // fx refuses FX_HOME == $HOME ("FX_HOME can't be your home folder").
    if (accountDir === os.homedir()) {
      log('--cindy-account-dir must not be the home directory: fx refuses FX_HOME=$HOME');
      process.exit(1);
    }
  }

  const located = locateFx();
  if (!located.fxPath) {
    log('fx binary not found. Tried:');
    for (const candidate of located.tried) log('  - ' + candidate);
    log('Install it with `' + INSTALL_CMD + '`, or set FX_PATH to the fx binary (or its directory).');
    process.exit(1);
  }
  log('using fx: ' + located.fxPath + ' (' + located.source + ')');

  const env = { ...process.env };
  if (accountDir) env.FX_HOME = accountDir;

  let agent;
  try {
    agent = spawn(located.fxPath, ['acp'], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env,
      windowsHide: true,
    });
  } catch (err) {
    log('failed to start `fx acp`:', messageOf(err));
    process.exit(1);
  }

  // ---- Byte-stream forwarding (line framed) ----
  // Cindy stdin -> fx stdin: raw pipe, byte-identical (including partial
  // lines and backpressure).
  process.stdin.pipe(agent.stdin);

  // fx stdout -> Cindy stdout: frame on '\n'. A complete line that parses as
  // a JSON-RPC error response with a matching class is re-serialized with
  // error.data._meta.cindy injected; every other line passes through as raw
  // bytes (keeping any trailing '\r'). At stream end, an incomplete tail
  // line is flushed as-is (no newline added) so the last ACP message is not
  // lost.
  let outBuf = Buffer.alloc(0);
  agent.stdout.on('data', (chunk) => {
    outBuf = outBuf.length ? Buffer.concat([outBuf, chunk]) : chunk;
    let idx;
    while ((idx = outBuf.indexOf(0x0a)) !== -1) {
      const raw = outBuf.subarray(0, idx);
      outBuf = outBuf.subarray(idx + 1);
      forwardAgentLine(raw);
    }
  });

  function forwardAgentLine(raw) {
    let msg = null;
    try { msg = JSON.parse(raw.toString('utf8')); } catch { msg = null; }
    if (msg && typeof msg === 'object' && !Array.isArray(msg)
      && msg.error && msg.id !== undefined && msg.result === undefined) {
      const merged = injectCindyErrorMeta(msg);
      if (merged) {
        writeAcp(Buffer.from(JSON.stringify(merged) + '\n', 'utf8'));
        return;
      }
    }
    writeAcp(Buffer.concat([raw, NL]));
  }

  function writeAcp(buf) {
    try { process.stdout.write(buf); } catch {}
  }

  // Exit sequencing: after fx exits, stdout must drain fully before we exit,
  // otherwise the last ACP message can be lost.
  let agentExitCode = null; // null = fx has not exited yet
  let stdoutDrained = false;
  let finished = false;

  const flushPartialStdout = () => {
    if (outBuf.length) {
      writeAcp(outBuf);
      outBuf = Buffer.alloc(0);
    }
  };

  function finish() {
    if (finished || agentExitCode === null || !stdoutDrained) return;
    finished = true;
    // Trailing bytes may still be in the pipe to process.stdout (async on
    // some platforms); leave a short grace period before exiting.
    setTimeout(() => process.exit(agentExitCode), STDOUT_FLUSH_GRACE_MS);
  }

  const markDrained = () => {
    stdoutDrained = true;
    finish();
  };
  agent.stdout.on('end', () => {
    flushPartialStdout();
    markDrained();
  });
  agent.stdout.on('close', markDrained);

  agent.on('exit', (code) => {
    agentExitCode = code === null ? 1 : code;
    finish();
    // Fallback: still exit if stdout 'end' never arrives (normally it comes first).
    setTimeout(() => {
      stdoutDrained = true;
      finish();
    }, STDOUT_DRAIN_FALLBACK_MS);
  });

  agent.on('error', (err) => {
    log('failed to start `fx acp`:', (err && err.stack) || err);
    process.exit(1);
  });

  // Stream errors such as EPIPE on the forwarding path must not crash the
  // process as uncaught exceptions; exit sequencing above owns shutdown.
  const swallowStreamError = (err) => {
    log('stream error:', (err && err.message) || err);
  };
  process.stdin.on('error', swallowStreamError);
  process.stdout.on('error', swallowStreamError);
  agent.stdin.on('error', swallowStreamError);
  agent.stdout.on('error', swallowStreamError);
}

// Unconditional (see header): Cindy require()s this entry from its bootstrap.
main();
