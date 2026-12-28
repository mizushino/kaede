import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { type Client, type Message, type ChatInputCommandInteraction, TextChannel } from 'discord.js';
import { DiscordTools } from '../src/mcp/discord_tools.js';
import { RequestCounter } from '../src/core/counter.js';
import type { Messenger } from '../src/core/messenger.js';
import type { Scheduler } from '../src/core/scheduler.js';
import { activeRequest, deferReplyIfPending, type ActiveRequest } from '../src/core/queue_state.js';
import { run as custom } from '../src/discord/commands/custom.js';
import type { Commands } from '../src/discord/commands/types.js';
import { McpAgent } from '../src/providers/mcp_agent.js';
import { BaseProvider } from '../src/providers/provider.js';

const input = { id: '11', channelId: '2', requesterId: '3', author: 'person', content: '質問' };
function fixture(t: TestContext, send: (request: ActiveRequest, data: {content:string; files?:string[]}[]) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-turns-'));
  const counter = new RequestCounter(root);
  const errors: string[] = [];
  const messenger = {
    channelId: '2', setActiveChannel(id: string) { messenger.channelId = id; },
    async startTyping() {}, stopTyping() {}, setStatus() {}, clearStatus() {}, setIdle() {}, dispose() {},
    async sendError(text: string) { errors.push(messenger.channelId + ':' + text); },
  };
  class Provider extends BaseProvider {
    readonly name = 'test';
    async sendPrompt(prompt: string) {
      const req = activeRequest(this.context.sessionKey)!;
      assert.equal(req.channelId, this.context.messenger.channelId);
      assert.equal(req.requesterId, this.context.messenger.requesterId);
      await send(req, JSON.parse(prompt.split('\n')[0]));
    }
  }
  const agent = new McpAgent({
    providerName: 'test', createProvider: args => new Provider(args), fatalAuthErrorMatch: 'fatal',
  }, messenger as unknown as Messenger, root, 'default', counter, {} as Scheduler, 'server');
  t.after(async () => {
    await agent.dispose();
    counter.flush();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, agent, counter, errors };
}

test('shared sessions keep the active channel, author and command model until the next matching turn', async t => {
  const start = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const seen: unknown[] = [];
  const { agent, errors, counter } = fixture(t, async (request, data) => {
    seen.push([request.channelId, request.requesterId, request.model, data.map(d => d.content)]);
    if (seen.length === 1) {
      start.resolve();
      await resume.promise;
      assert.throws(() => deferReplyIfPending(request, { channelId: '4', content: 'wrong' }), /channel/);
      assert.equal(deferReplyIfPending(request, { channelId: '2', content: 'ok' }), undefined);
      throw new Error('fatal test');
    }
    request.meter.sentMessages();
  });
  const command = { agent: async () => agent, promptLoader: { getPrompt: () => ({ name: 'summary', model: 'special', content: '要約' }) } };
  let receipt = '';
  await custom(command as unknown as Commands, {
    id: '10', channelId: '2', commandName: 'summary', user: { username: 'test', id: '3' },
    options: { getString: () => '' }, async deferReply() {}, async editReply(text: string) { receipt = text; },
  } as unknown as ChatInputCommandInteraction);
  await start.promise;
  assert.match(receipt, /受け付け/);
  assert.equal(agent.model, 'default');
  const first = agent.processMessage(input, []);
  const other = agent.processMessage({ ...input, requesterId: '9' }, []);
  const second = agent.processMessage({ ...input, channelId: '4' }, []);
  await agent.setModel('next');
  const third = agent.processMessage({ ...input, channelId: '4' }, []);
  assert.equal(agent.messenger.channelId, '2');
  assert.equal(agent.messenger.requesterId, '3');
  resume.resolve();
  await Promise.all([first, other, second, third]);
  assert.deepEqual(errors, ['2:fatal test']);
  assert.deepEqual(seen, [
    ['2', '3', 'special', ['要約']], ['2', '3', 'default', ['質問']],
    ['2', '9', 'default', ['質問']], ['4', '3', 'default', ['質問']], ['4', '3', 'next', ['質問']],
  ]);
  assert.equal(activeRequest('server'), undefined);
  assert.deepEqual(counter.getLogs().map(row => row.sent), [0, 1, 1, 1, 1]);
});

test('independent counters survive interleaved sends and a retry is suppressed only after this request sent', async t => {
  const channel = Object.create(TextChannel.prototype);
  channel.send = async () => ({ id: '999' });
  const discord = new DiscordTools({ channels: { fetch: async () => channel } } as unknown as Client);
  const { agent, counter } = fixture(t, async req => {
    const other = counter.startRequest('other', 2);
    other.sentMessages(2);
    assert.equal(req.meter.sent, 0);
    await discord.sendMessage({ channelId: req.channelId, content: '回答' }, 'server');
    throw new Error('stream closed after sending');
  });
  await agent.processMessage(input, []);
  assert.deepEqual(counter.getLogs().map(row => [row.model, row.sent]), [['test:default', 1], ['other', 2]]);
});
