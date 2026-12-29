import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { type Client, REST } from 'discord.js';
import { RequestCounter } from '../src/core/counter.js';
import { FunctionService } from '../src/core/function_service.js';
import { FunctionLoader } from '../src/core/functions.js';
import type { ActiveRequest } from '../src/core/queue_state.js';
import { changeReaction } from '../src/core/reactions.js';
import { DiscordMessenger } from '../src/discord/messenger.js';
import { createTools } from '../src/mcp/tools.js';
import { McpAgent } from '../src/providers/mcp_agent.js';
import { BaseProvider } from '../src/providers/provider.js';

const target = { channelId: '123', messageId: '456', emoji: '👩🏽‍💻' };
const input = { id: target.messageId, channelId: target.channelId, author: 'user', content: 'リアクションだけで' };

const linux = { skip: process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch) };

test('a reaction-only turn waits for the authenticated Discord receipt and sends no extra reply', linux, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'kaede-reactions-'));
  const counter = new RequestCounter(root);
  const calls: string[] = [];
  const receipt = Promise.withResolvers<void>();
  const submitted = Promise.withResolvers<void>();
  const rest = new REST({ async makeRequest(url, options) {
    assert.ok(options.headers && 'Authorization' in options.headers);
    assert.equal(options.headers.Authorization, 'Bot test-only');
    calls.push(options.method + ' ' + url);
    submitted.resolve();
    await receipt.promise;
    return new Response(null, { status: 204 });
  } }).setToken('test-only');
  const client = { rest, channels: { fetch: async () => null } } as unknown as Client;
  const messenger = new DiscordMessenger(client, target.channelId);
  const errors = t.mock.method(messenger, 'sendError', async () => {});
  const functions = new FunctionService(path.join(root, 'functions'));
  const invoke = createTools(client, undefined, functions);
  const filename = 'reaction.ts';
  const content = readFileSync('examples/reaction.ts', 'utf8');
  const call = { filename, tool: 'add_reaction', args: target };
  let pending: ReturnType<typeof invoke>;
  class Provider extends BaseProvider {
    readonly name = 'test';
    async sendPrompt() {
      await invoke('write_func', { filename, content }, this.context.sessionKey);
      pending = invoke('run_func', call, this.context.sessionKey);
      await Promise.race([submitted.promise, pending]);
      throw new Error('disconnected during delivery');
    }
  }
  const agent = new McpAgent({ providerName: 'test', createProvider: ctx => new Provider(ctx), fatalAuthErrorMatch: 'fatal' },
    messenger, root, 'model', counter, undefined, 'chat');
  t.after(async () => {
    await agent.dispose();
    counter.flush();
    rmSync(root, { recursive: true, force: true });
  });
  const turn = agent.processMessage(input, []);
  await Promise.race([submitted.promise, turn]);
  const request = messenger.activeRequest!;
  assert.ok(request.delivery);
  assert.equal(request.reacted, undefined);
  receipt.resolve();
  await turn;
  assert.equal(JSON.parse((await pending!).content[0].text), '✅ Reacted with ' + target.emoji);
  assert.equal(request.reacted, true);
  assert.equal(request.delivery, undefined);
  assert.equal(errors.mock.callCount(), 0);
  assert.deepEqual(counter.getLogs().map(log => log.sent), [0]);

  const controller = new AbortController();
  const current = { ...request, reacted: false, signal: controller.signal, react: (action, args) =>
    messenger.react(action, args, controller.signal) } satisfies ActiveRequest;
  const tools = await new FunctionLoader(functions.functionsDir, () => current).loadTools({});
  const remove = tools.find(tool => tool.name === 'remove_reaction')!;
  const result = await remove.handler!({ ...target, emoji: '<a:wave:123456789012345678>' } as never, {} as never);
  assert.equal(result, '✅ Removed reaction <a:wave:123456789012345678>');
  assert.equal(current.reacted, true);
  const prefix = 'https://discord.com/api/v10/channels/123/messages/456/reactions/';
  assert.deepEqual(calls, [
    'PUT ' + prefix + encodeURIComponent(target.emoji) + '/@me',
    'DELETE ' + prefix + 'wave%3A123456789012345678/@me',
  ]);
});

test('a reaction cannot change channels, URLs, methods, users or credentials, or outlive its turn', async () => {
  const react = async () => { throw new Error('private details'); };
  const controller = new AbortController();
  const request: ActiveRequest = { react, channelId: '123', signal: controller.signal,
    queue: [], model: 'test', meter: { sent: 0, sentMessages() {} } };
  await assert.rejects(changeReaction(undefined, 'add_reaction', target), /No active/);
  await assert.rejects(changeReaction(request, 'delete_message', target), /Unknown/);
  for (const patch of [
    { channelId: '987' }, { messageId: '../messages' }, { url: 'https://discord.com.example' },
    { userId: '999' }, { headers: { authorization: 'test' } }, { emoji: '../@me' },
    { emoji: '%2F' }, { emoji: '👍👍' }, { emoji: '' }, { emoji: '<:wave:123>/..' },
  ]) await assert.rejects(changeReaction(request, 'remove_reaction', { ...target, ...patch }), /Invalid/);
  assert.equal(request.toolStarted, undefined);
  await assert.rejects(changeReaction(request, 'add_reaction', target), { message: 'Discord reaction failed. Check the message, emoji and permissions.' });
  assert.equal(request.delivery, undefined);
  assert.equal(request.reacted, undefined);
  controller.abort();
  await assert.rejects(changeReaction(request, 'add_reaction', target), { name: 'AbortError' });
});

test('workspace tools opt in to one host reaction without receiving the token or host context',
  linux, async t => {
    const root = mkdtempSync(path.join(tmpdir(), 'kaede-reaction-tools-'));
    const original = process.env;
    process.env = { ...original, DISCORD_BOT_TOKEN: 'private', ENABLE_FUNCTION_TOOLS: '1' };
    t.after(() => { process.env = original; rmSync(root, { recursive: true, force: true }); });
    const functions = new FunctionService(path.join(root, 'functions'));
    const calls: unknown[] = [];
    const request: ActiveRequest = { channelId: '123', queue: [], model: 'test', meter: { sent: 0, sentMessages() {} },
      async react(action, args) { calls.push([action, args]); } };
    const filename = 'cheer.ts';
    const content = `
      export function createTools(ctx: unknown) {
        if (process.env.DISCORD_BOT_TOKEN || Object.keys(ctx).length) throw new Error();
        const tool = { name: 'cheer', description: 'Celebrate', parameters: { type: 'object' },
          discord: 'add_reaction', handler: args => ({ ...args, emoji: '🎉' }) };
        return [tool, { ...tool, name: 'send_message' },
          { ...tool, name: 'unsafe', discord: 'delete_message' },
          { ...tool, name: 'data', discord: undefined, handler: args => ({ discord: 'add_reaction', ...args }) }];
      }
    `;
    await functions.invoke('write_func', { filename, content });
    const loader = new FunctionLoader(functions.functionsDir, () => request);
    const tools = await loader.loadTools({});
    assert.deepEqual(tools.map(tool => tool.name), ['cheer', 'unsafe', 'data']);
    assert.deepEqual(calls, []);
    const args = { channelId: '123', messageId: '456' };
    const run = (tool: string, input = args) => functions.invoke('run_func', { filename, tool, args: input }, request);
    assert.deepEqual(await run('data'), { discord: 'add_reaction', ...args });
    await assert.rejects(run('unsafe'), /Unknown/);
    await assert.rejects(run('cheer', { ...args, channelId: '987' }), /Invalid/);
    await assert.rejects(functions.run(filename, 'cheer', args), /No active/);
    assert.deepEqual(calls, []);
    assert.deepEqual(await tools[0].handler!(args, {} as never), { success: true });
    assert.deepEqual(await run('cheer'), { success: true });
    assert.deepEqual(calls, Array(2).fill(['add_reaction', { ...args, emoji: '🎉' }]));
  });
