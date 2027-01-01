import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import type { ThreadItem } from '@openai/codex-sdk';
import type { RequestCounter } from '../src/core/counter.js';
import type { Messenger } from '../src/core/messenger.js';
import { CodexCodeProvider } from '../src/providers/codex.js';
import { CodexAgent } from '../src/providers/codex_agent.js';
import { CodexAppServer } from '../src/providers/codex_app_server.js';

test('Codex counts failed tools once at completion, including commands without exit codes', () => {
  let failures = 0;
  const messenger = {
    setStatus() {}, onToolFailure() { failures++; },
  } as unknown as Messenger;
  const provider = new CodexCodeProvider({ messenger, channelId: 'c', workspaceDir: tmpdir(), sessionKey: 'test' });
  const command = { id: 'cmd', type: 'command_execution', command: 'test', aggregated_output: '' } as const;
  const patch = { id: 'patch', type: 'file_change' as const, changes: [] };
  const check = (item: ThreadItem, expected: number) => {
    failures = 0;
    provider['handleEvent']({ type: 'item.started', item });
    provider['handleEvent']({ type: 'item.updated', item });
    assert.equal(failures, 0);
    provider['handleEvent']({ type: 'item.completed', item });
    assert.equal(failures, expected);
  };
  check({ ...command, status: 'failed' }, 1);
  check({ ...command, status: 'failed', exit_code: 1 }, 1);
  check({ ...command, status: 'completed', exit_code: 1 }, 1);
  check({ ...command, status: 'completed', exit_code: 0 }, 0);
  check({ ...patch, status: 'failed' }, 1);
  check({ ...patch, status: 'completed' }, 0);
  check({ type: 'mcp_tool_call', id: 'call', server: 'test', tool: 'read', arguments: {}, status: 'failed' }, 1);
});

test('Codex app-server declined patches report a tool failure instead of a silent voice turn', async t => {
  const messenger = {
    channelId: 'c', setStatus() {}, clearStatus() {}, stopTyping() {}, setIdle() {}, dispose() {},
  } as unknown as Messenger;
  const counter = { startRequest: () => ({ sent: 0 }) } as unknown as RequestCounter;
  const agent = new CodexAgent(messenger, tmpdir(), 'model', counter, undefined, 'test');
  t.after(() => agent.dispose());
  const provider = agent['provider'] as CodexCodeProvider;
  const turn = { id: 'turn', status: 'completed' };
  const item = { id: 'patch', type: 'fileChange', status: 'declined', changes: [] };
  const notices = [
    { method: 'item/completed', params: { threadId: 'thread', turnId: turn.id, item } },
    { method: 'turn/completed', params: { threadId: 'thread', turn } },
  ];
  const server: CodexAppServer = Object.assign(Object.create(CodexAppServer.prototype), {
    thread: 'thread', async prepareThread() {}, async rpc() { return { turn }; },
    async read() { return notices.shift(); },
  });
  provider['ensureThreadStateLoaded'] = async () => {};
  provider['threadEvents'] = () => server.events('test', 'thread', {}, undefined);
  agent['buildPrompt'] = () => 'test';
  const failures: string[] = [];
  const voice = { signal: new AbortController().signal, speak: t.mock.fn(), silent: t.mock.fn(), failed: t.mock.fn() };
  await agent.processMessage({
    id: '1', channelId: 'c', requesterId: 'u', author: 'person', content: 'test', kind: 'voice', voice,
    growth: { hints: [], failure: reason => failures.push(reason) },
  }, []);
  assert.deepEqual(failures, ['tool', 'provider']);
  assert.equal(voice.failed.mock.callCount(), 1);
  assert.equal(voice.silent.mock.callCount(), 0);
});
