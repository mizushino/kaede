import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import os from 'node:os';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Messenger } from '../src/core/messenger.js';
import { PromptQueue } from '../src/core/prompt_queue.js';

test('Claude only accepts events from the stream that owns the current turn', async t => {
  const env = process.env;
  process.env = { CLAUDE_COMMAND: 'mock' };
  const url = 'data:text/javascript,' + encodeURIComponent(`
    export const queries = [];
    export function query(args) { return queries.shift()(args); }
    export function getSessionInfo() {}
    export function deleteSession() {}
  `);
  const hook = registerHooks({
    resolve(name, context, next) {
      if (name === '@anthropic-ai/claude-agent-sdk') return { url, shortCircuit: true };
      return next(name, context);
    },
  });
  t.after(() => { hook.deregister(); process.env = env; });
  const { queries } = await import(url);
  const { ClaudeCodeProvider } = await import('../src/providers/claude.js');

  function mockQuery() {
    const ready = Promise.withResolvers<Options>();
    const events = new PromptQueue<object>();
    queries.push(({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => ({
      // Closing the SDK can leave a final read in flight.
      close() {},
      async *[Symbol.asyncIterator]() {
        await prompt[Symbol.asyncIterator]().next();
        ready.resolve(options);
        for await (const message of events) {
          if (message instanceof Error) throw message;
          yield message;
        }
      },
    }));
    return { events, ready: ready.promise };
  }

  for (const late of ['EOF', 'error', 'result']) {
    await t.test('late ' + late + ' after a model change', async t => {
      const status = t.mock.fn();
      const messenger = { clearStatus() {}, stopTyping() {}, setStatus: status } as unknown as Messenger;
      const provider = new ClaudeCodeProvider({ messenger, channelId: '2', workspaceDir: os.tmpdir(), sessionKey: 'mock' });
      t.after(() => provider.dispose());
      const old = mockQuery();
      const first = provider.sendPrompt('first', { model: 'old' });
      const oldOptions = await old.ready;
      old.events.push({ type: 'result', subtype: 'success', session_id: 'old' });
      await first;
      await provider.setModel();

      const fresh = mockQuery();
      const next = provider.sendPrompt('second', { model: 'new' });
      let settled = false;
      void next.then(() => { settled = true; }, () => { settled = true; });
      await fresh.ready;
      fresh.events.push({ type: 'system', session_id: 'new' });
      await setImmediate();
      if (late === 'error') old.events.push(new Error('late failure'));
      if (late === 'result') {
        old.events.push({ type: 'tool_progress', tool_name: 'Read', session_id: 'old' });
        old.events.push({ type: 'result', subtype: 'success', session_id: 'old' });
      }
      old.events.close();
      await setImmediate();
      assert.equal(settled, false);
      assert.equal(provider['currentSessionId'], 'new');
      const permission = await oldOptions.canUseTool!('Read', {}, {
        toolUseID: 'late', requestId: 'old', signal: new AbortController().signal,
      });
      assert.equal(permission?.behavior, 'deny');
      assert.equal(status.mock.callCount(), 0);
      fresh.events.push({ type: 'result', subtype: 'success', session_id: 'new' });
      fresh.events.close();
      await next;
    });
  }

  await t.test('EOF still fails a pending turn on the active stream', async t => {
    const messenger = { clearStatus() {}, stopTyping() {} } as Messenger;
    const provider = new ClaudeCodeProvider({ messenger, channelId: '2', workspaceDir: os.tmpdir(), sessionKey: 'mock' });
    t.after(() => provider.dispose());
    const current = mockQuery();
    const turn = provider.sendPrompt('current');
    await current.ready;
    current.events.close();
    await assert.rejects(turn, /stream ended without a result/);
  });
});
