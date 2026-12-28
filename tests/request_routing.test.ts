import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { type Client, type Message, type ChatInputCommandInteraction, TextChannel } from 'discord.js';
import { DiscordMessenger } from '../src/discord/messenger.js';
import { DiscordTools } from '../src/mcp/discord_tools.js';
import { RequestCounter } from '../src/core/counter.js';
import type { Messenger } from '../src/core/messenger.js';
import type { Scheduler } from '../src/core/scheduler.js';
import { activeRequest, deferReplyIfPending, type ActiveRequest } from '../src/core/queue_state.js';
import { GrowthChannels } from '../src/growth/store.js';
import { run as custom } from '../src/discord/commands/custom.js';
import type { Commands } from '../src/discord/commands/types.js';
import { receive, type MessageContext } from '../src/discord/messages.js';
import { McpAgent } from '../src/providers/mcp_agent.js';
import { BaseProvider } from '../src/providers/provider.js';
import { pruneAttachments, receiveAttachments } from '../src/security/attachments.js';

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

test('attachment download cannot reorder turns or retroactively opt a user into learning', async t => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', async () => {
    started.resolve();
    await finish.promise;
    return new Response('local attachment');
  });
  const seen: string[] = [];
  const { agent, root } = fixture(t, async (_, data) => {
    seen.push(data[0].content);
    if (seen.length === 1) {
      const [file] = data[0].files!;
      assert.equal(fs.readFileSync(file, 'utf8'), 'local attachment');
    }
  });
  const growth = new GrowthChannels(root, '1', async () => null);
  const ctx = {
    growth, agent: async () => agent, filter: { shouldRespond: () => true },
    duplicate: () => false, model: 'default', temp: root,
  } as unknown as MessageContext;
  const msg = {
    ...input, author: { username: input.author, id: '3' }, client: { user: { id: '1' } }, guildId: '44',
    attachments: new Map([['1', { name: 'test.txt', size: 16, url: 'mock', contentType: 'text/plain' }]]),
  };
  const first = receive(ctx, msg as unknown as Message);
  await started.promise;
  growth.forChannel('2').join('3');
  const second = receive(ctx, { ...msg, id: '12', content: '次の質問', attachments: new Map() } as unknown as Message);
  finish.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(seen, ['質問', '次の質問']);
  const profile = JSON.parse(fs.readFileSync(path.join(root, 'growth/1/2/3.json'), 'utf8'));
  assert.deepEqual(profile.events.map((e: {id:string}) => e.id), ['12']);
  assert.equal(fs.readdirSync(root).some(name => name.startsWith('kaede-incoming-')), false);
});

test('incoming files enforce a combined byte limit, clean partial downloads and leave provider state alone', async t => {
  const { root } = fixture(t, async () => {});
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('1234'));
  const file = { name: 'test.txt', size: 4, contentType: null, url: 'mock' };
  await assert.rejects(receiveAttachments(root, [file, { ...file, size: 32 * 1024 * 1024 }], [], []), /32 MiB/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(fs.readdirSync(root), []);
  const name = 'kaede-incoming-00000000-0000-0000-0000-000000000000_a.txt';
  fs.writeFileSync(path.join(root, name), 'expired');
  fs.writeFileSync(path.join(root, 'other.txt'), 'keep');
  await pruneAttachments(root);
  assert.ok(fs.existsSync(path.join(root, name)));
  await pruneAttachments(root, Date.now() + 90_000_000);
  assert.deepEqual(fs.readdirSync(root), ['other.txt']);
});

test('invalid attachments do not discard other queued messages or mix users in the same channel', async t => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const seen: string[][] = [];
  const { agent, errors } = fixture(t, async (req, data) => {
    seen.push(data.map(item => item.content));
    if (seen.length === 1) {
      started.resolve();
      await finish.promise;
      assert.equal(deferReplyIfPending(req, { channelId: '2', content: 'first answer' }), undefined);
    }
  });
  const first = agent.processMessage(input, []);
  await started.promise;
  const other = { ...input, requesterId: '4' };
  const invalid = agent.processMessage(other, [], [], async () => { throw new Error('invalid attachment'); });
  const valid = agent.processMessage({ ...other, content: '質問2' }, []);
  const last = agent.processMessage({ ...input, content: '質問3' }, []);
  finish.resolve();
  await Promise.all([first, invalid, valid, last]);
  assert.deepEqual(errors, ['2:invalid attachment']);
  assert.deepEqual(seen, [['質問'], ['質問2'], ['質問3']]);
});

test('Discord native and MCP replies share UTF-16 safe splitting, references and image handling', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-send-'));
  const previous = process.env.WORKSPACE_DIR;
  process.env.WORKSPACE_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.WORKSPACE_DIR;
    else process.env.WORKSPACE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(root, 'test.png'), 'mock image');
  const sent: { content?: string; reply?: {messageReference: string}; files?: unknown[] }[] = [];
  const channel = Object.create(TextChannel.prototype);
  channel.send = async (data: typeof sent[number]) => {
    sent.push(data);
    return { id: String(sent.length) };
  };
  const client = { channels: { fetch: async () => channel } } as unknown as Client;
  const messenger = new DiscordMessenger(client, '2');
  const discord = new DiscordTools(client);
  const content = 'あ'.repeat(1999) + '🍁' + '明日'.repeat(550);
  const { agent, counter, errors } = fixture(t, async req => {
    messenger.activeRequest = req;
    assert.equal(await messenger.sendMessage('2', content, '11', 'test.png'), 2);
    const result = await discord.sendMessage({ channelId: '2', content, messageId: '11', imagePath: 'test.png' }, 'server');
    assert.match(result.content[0].text, /Message ID: 3/);
    await messenger.sendMessage('2', undefined, undefined, 'test.png');
  });
  await agent.processMessage(input, []);
  assert.deepEqual(errors, []);
  assert.equal(counter.getLogs()[0].sent, 5);
  for (const i of [0, 2]) {
    const pair = sent.slice(i, i + 2);
    assert.equal(pair.map(x => x.content).join(''), content);
    assert.ok(pair.every(x => x.content!.length <= 2000 && x.content!.isWellFormed()));
    assert.deepEqual(pair.map(x => [x.reply?.messageReference, x.files?.length]), [['11', undefined], [undefined, 1]]);
  }
  assert.equal(sent[4].files?.length, 1);
});
