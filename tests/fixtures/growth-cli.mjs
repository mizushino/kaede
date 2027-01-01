#!/usr/bin/env node
// Local SDK peers used by the Growth tests. Never connect to a remote service.
import assert from 'node:assert/strict';
import readline from 'node:readline';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';

setTimeout(() => process.exit(1), 8000).unref();
const env = process.env;
const args = process.argv.slice(2);
const send = value => console.log(JSON.stringify(value));
assert.equal(env.DISCORD_BOT_TOKEN, undefined);
assert.equal(env.GROWTH_API_KEY, undefined);
switch (env.AGENT_PROVIDER) {
  case 'codex': {
    assert.equal(env.CODEX_API_KEY, 'test-codex');
    assert.ok(args.includes('read-only'));
    assert.deepEqual(args.filter(arg => arg.startsWith('mcp_servers')), ['mcp_servers={}']);
    assert.ok(args.includes('features.shell_tool=false'));
    assert.ok(args.includes('history.persistence="none"'));
    assert.deepEqual(args.filter(arg => arg.startsWith('web_search=')), ['web_search="disabled"']);
    assert.ok(args.includes('openai_base_url="https://codex.invalid"'));
    assert.equal(args[args.indexOf('--model') + 1], 'growth-model');
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    assert.match(input, /Input JSON/);
    const sourceTask = input.includes('You maintain this bot workspace');
    if (input.includes('自主練習です。')) {
      const { tasks } = JSON.parse(input.split('Input JSON:\n')[1]);
      assert.equal(tasks.length, 18);
      assert.ok(tasks.every(task => !('answer' in task)));
      const answers = Object.fromEntries(tasks.map(t => [t.id, '?']));
      send({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: JSON.stringify(answers) } });
      break;
    }
    if (sourceTask) {
      const data = JSON.parse(input.split('Input JSON:\n')[1]);
      assert.deepEqual(Object.keys(data), ['sources', 'metrics']);
      assert.equal(data.metrics.failures, 1);
    }
    send({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: sourceTask ? 'null' : '{"ok":true}' } });
    break;
  }
  case 'claude': {
    assert.equal(env.ANTHROPIC_API_KEY, 'test-claude');
    assert.ok(args.includes('--model=chat-model'));
    assert.ok(args.includes('--strict-mcp-config'));
    assert.ok(args.includes('--no-session-persistence'));
    const lines = readline.createInterface({ input: process.stdin });
    for await (const line of lines) {
      const message = JSON.parse(line);
      if (message.type === 'control_request') {
        send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } });
      } else if (message.type === 'user') {
        send({ type: 'result', subtype: 'success', result: '{"ok":true}', is_error: false, session_id: 'test' });
        break;
      }
    }
    break;
  }
  case 'acp':
  case 'antigravity': {
    assert.equal(args[0], env.AGENT_PROVIDER === 'acp' ? '--acp' : 'acp');
    if (env.AGENT_PROVIDER === 'acp') assert.equal(env.SERVICE_KEY, 'test-acp');
    let model;
    const { agent, client } = acp.methods;
    const peer = acp.agent()
      .onRequest(agent.initialize, ({ params }) => {
        assert.equal(params.clientCapabilities.fs.readTextFile, false);
        return { protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: {} };
      })
      .onRequest(agent.session.new, ({ params }) => {
        assert.deepEqual(params.mcpServers, []);
        return { sessionId: 'growth-test' };
      })
      .onRequest(agent.session.setConfigOption, ({ params }) => {
        model = params.value;
        return { configOptions: [] };
      })
      .onRequest(agent.session.prompt, async ({ params, client: connection }) => {
        const { sessionId } = params;
        assert.equal(model, 'chat-model');
        const permission = await connection.request(client.session.requestPermission, {
          sessionId, toolCall: { toolCallId: '1', kind: 'edit' },
          options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
        });
        assert.equal(permission.outcome.outcome, 'cancelled');
        for (const text of ['{"ok":', 'true}']) {
          await connection.notify(client.session.update, {
            sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
          });
        }
        return { stopReason: 'end_turn' };
      })
      .connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
    await peer.closed;
    break;
  }
  default: throw new Error('Unknown test provider');
}
