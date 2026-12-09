#!/usr/bin/env node
// Fake `fx` binary for tests. Behavior is selected by argv and env vars:
//   FAKE_FX_VERSION        --version output (default "0.0.19")
//   FAKE_FX_AUTH_MODE      signed-out | configured | gateway (status --json)
//   FAKE_FX_USAGE_MODE     budget | unavailable (usage --json)
//   FAKE_FX_ACP_AUTH_FAIL  "1" makes ACP initialize fail like a signed-out fx
//   FAKE_FX_PROMPT_ERROR   message returned as the session/prompt error
//   FAKE_FX_PARTIAL_TAIL   "1" writes an unterminated line at ACP stdin EOF
//   FAKE_FX_MARKER         file to append one JSON line per invocation to

'use strict';

const fs = require('node:fs');
const readline = require('node:readline');

function mark(record) {
  const file = process.env.FAKE_FX_MARKER;
  if (!file) return;
  try { fs.appendFileSync(file, JSON.stringify(record) + '\n'); } catch {}
}

function statusObject() {
  const mode = process.env.FAKE_FX_AUTH_MODE || 'configured';
  if (mode === 'signed-out') {
    return {
      kind: 'status',
      model: 'google/gemini-4-neon',
      auth: 'missing',
      auth_refreshable: false,
      auth_help: 'fx needs access to Vercel AI Gateway. Run fx login to sign in.',
      permission_mode: 'auto',
      mode: 'auto',
      workspace: process.cwd(),
    };
  }
  if (mode === 'gateway') {
    return {
      kind: 'status',
      model: 'openai/gpt-6-luna',
      auth: 'fx login',
      auth_refreshable: true,
      team: 'Acme Team',
      permission_mode: 'auto',
      mode: 'auto',
      workspace: process.cwd(),
    };
  }
  return {
    kind: 'status',
    model: 'test/model-a',
    model_source: 'magpie',
    auth: 'configured provider',
    connected_providers: ['magpie'],
    auth_refreshable: false,
    permission_mode: 'auto',
    mode: 'auto',
    workspace: process.cwd(),
  };
}

function usageObject() {
  const mode = process.env.FAKE_FX_USAGE_MODE || 'budget';
  if (mode === 'unavailable') {
    return {
      kind: 'usage', schema_version: 2, source: 'ai_gateway', period: 'month',
      status: 'unavailable', reason: 'unsupported_provider', fetched_at_ms: null,
      budget: null,
      totals: { total_tokens: 0, input_tokens: 0, output_tokens: 0, spend: 0, request_count: 0 },
      models: [], codex: null, grok: null,
    };
  }
  if (mode === 'codex') {
    return {
      kind: 'usage', schema_version: 2, source: 'chatgpt', period: 'month',
      status: 'ready', reason: null, fetched_at_ms: 1700000000000,
      budget: null,
      totals: { total_tokens: 10, input_tokens: 10, output_tokens: 0, spend: 0, request_count: 1 },
      models: [],
      codex: {
        plan: 'plus',
        limits: [{
          name: 'Codex',
          primary: { used_percent: 42, window_seconds: 18000, resets_at_ms: 1700003600000 },
          secondary: { used_percent: 18.5, window_seconds: 604800, resets_at_ms: null },
        }],
        credits: { has_credits: true, unlimited: false, balance: null },
        spend_limit_reached: false,
      },
      grok: null,
    };
  }
  return {
    kind: 'usage', schema_version: 2, source: 'ai_gateway', period: 'month',
    status: 'ready', reason: null, fetched_at_ms: 1700000000000,
    budget: { limit: 100, spent: 25, period: 'weekly' },
    totals: { total_tokens: 1000, input_tokens: 800, output_tokens: 200, spend: 25, request_count: 10 },
    models: [], codex: null, grok: null,
  };
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function runAcp() {
  mark({ argv: process.argv.slice(2), FX_HOME: process.env.FX_HOME || null, FX_AUTO_UPGRADE: process.env.FX_AUTO_UPGRADE || null });
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || msg.id === undefined) return; // notifications need no reply
    if (msg.method === 'initialize') {
      if (process.env.FAKE_FX_ACP_AUTH_FAIL === '1') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'fx needs access to Vercel AI Gateway. Run fx login to sign in, fx login vercel --api-key to use an API key, or set AI_GATEWAY_API_KEY.' } });
        return;
      }
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { _meta: { fx: { steering: true, historyPages: true } } }, agentInfo: { name: 'fx', title: 'fx', version: '0.0.19' }, authMethods: [] } });
    } else if (msg.method === 'session/new') {
      send({
        jsonrpc: '2.0', id: msg.id,
        result: {
          sessionId: 'fake-session',
          configOptions: [
            { id: 'provider', name: 'Provider', type: 'select', currentValue: 'magpie', options: [{ value: 'magpie', name: 'magpie' }] },
            { id: 'model', name: 'Model', type: 'select', currentValue: 'test/model-a', options: [
              { value: 'test/model-a', name: 'Model A' },
              { value: 'test/model-b', name: 'Model B' },
            ] },
            { id: 'mode', name: 'Session Mode', type: 'select', currentValue: 'auto', options: [
              { value: 'auto', name: 'Auto' },
              { value: 'ask', name: 'Ask' },
              { value: 'full-access', name: 'Full access' },
            ] },
          ],
          modes: { currentModeId: 'auto', availableModes: [
            { id: 'auto', name: 'Auto' },
            { id: 'ask', name: 'Ask' },
            { id: 'full-access', name: 'Full access' },
          ] },
        },
      });
    } else if (msg.method === 'session/prompt') {
      const steer = msg.params && msg.params._meta && msg.params._meta.fx && msg.params._meta.fx.steer === true;
      if (steer) {
        mark({ argv: ['acp-steer'], steer: true, prompt: msg.params.prompt });
        const outcome = process.env.FAKE_FX_STEER === 'dropped' ? 'dropped' : 'absorbed';
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', _meta: { fx: { steering: outcome } } } });
        return;
      }
      if (process.env.FAKE_FX_PROMPT_ERROR) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: process.env.FAKE_FX_PROMPT_ERROR } });
        return;
      }
      if (process.env.FAKE_FX_CONTEXT_CHUNK === '1') {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', messageId: 'ctx1', content: { type: 'text', text: '[context] skill descriptions shortened: 14; source=compiled default\n' } } } });
      }
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'pong' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    } else if (msg.method === 'session/close') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found: ' + msg.method } });
    }
  });
  rl.on('close', () => {
    if (process.env.FAKE_FX_PARTIAL_TAIL === '1') {
      // Unterminated last line: the bridge must flush it on stream end.
      process.stdout.write('{"jsonrpc":"2.0","method":"fake/tail"}');
    }
    process.exit(0);
  });
}

function main() {
  const args = process.argv.slice(2);
  mark({ argv: args, FX_HOME: process.env.FX_HOME || null, FX_AUTO_UPGRADE: process.env.FX_AUTO_UPGRADE || null });
  if (args[0] === '--version' || args[0] === '-v') {
    process.stdout.write((process.env.FAKE_FX_VERSION || '0.0.19') + '\n');
    return;
  }
  if (args[0] === 'status') {
    process.stdout.write(JSON.stringify(statusObject()) + '\n');
    return;
  }
  if (args[0] === 'usage') {
    process.stdout.write(JSON.stringify(usageObject()) + '\n');
    return;
  }
  if (args[0] === 'models') {
    if (process.env.FAKE_FX_MODELS_LS === '1') {
      process.stdout.write(JSON.stringify({
        kind: 'models',
        models: [
          { id: 'test/model-a', name: 'Model A', efforts: ['auto', 'none', 'low', 'high'] },
          { id: 'test/model-b', name: 'Model B', efforts: ['medium', 'bogus'] },
        ],
      }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({
        kind: 'models',
        models: [
          { id: 'test/model-a', source: 'magpie' },
          { id: 'test/model-b', source: 'magpie' },
        ],
      }) + '\n');
    }
    return;
  }
  if (args[0] === 'acp') {
    runAcp();
    return;
  }
  process.stderr.write('fake fx: unknown args ' + args.join(' ') + '\n');
  process.exit(2);
}

main();
