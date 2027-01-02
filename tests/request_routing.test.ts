import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { type Client, type Guild, type Message, type ChatInputCommandInteraction, MessageType, TextChannel, VoiceChannel } from 'discord.js';
import { DiscordMessenger } from '../src/discord/messenger.js';
import { observeReplies, sendDiscordMessage } from '../src/discord/delivery.js';
import { DiscordTools } from '../src/mcp/discord_tools.js';
import { RequestCounter } from '../src/core/counter.js';
import { createTools as copilotTools } from '../src/core/tools.js';
import { getDiscordToolContracts } from '../src/core/tool_contract.js';
import { runSlashCommand } from '../src/core/tool_actions.js';
import type { Messenger } from '../src/core/messenger.js';
import type { Scheduler } from '../src/core/scheduler.js';
import { acceptSteeredInput, activeRequest, deferReplyIfPending, type ActiveRequest } from '../src/core/queue_state.js';
import { commandForConversation } from '../src/discord/commands/conversation.js';
import { GrowthChannels } from '../src/growth/store.js';
import { run as custom } from '../src/discord/commands/custom.js';
import type { Commands } from '../src/discord/commands/types.js';
import { processConversation, receive, type MessageContext } from '../src/discord/messages.js';
import { McpAgent } from '../src/providers/mcp_agent.js';
import { BaseProvider } from '../src/providers/provider.js';
import { pruneAttachments, receiveAttachments } from '../src/security/attachments.js';

const input = { id: '11', channelId: '2', requesterId: '3', author: 'person', content: '質問' };
const bot = { id: '1234567890123456789', username: 'wakaba', bot: true };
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
    options: { getString: () => '' }, async deferReply() {}, async editReply(text: string | { content: string }) { receipt = typeof text === 'string' ? text : text.content; },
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
  assert.deepEqual(errors, ['2:AI の応答を取得できませんでした。']);
  assert.deepEqual(seen, [
    ['2', '3', 'special', ['要約']], ['2', '3', 'default', ['質問']],
    ['2', '9', 'default', ['質問']], ['4', '3', 'default', ['質問']], ['4', '3', 'next', ['質問']],
  ]);
  assert.equal(activeRequest('server'), undefined);
  assert.deepEqual(counter.getLogs().map(row => row.sent), [0, 1, 1, 1, 1]);
});

test('independent counters survive interleaved sends and a retry is suppressed only after this request sent', async t => {
  const channel = Object.create(TextChannel.prototype);
  channel.send = async () => ({ id: '999', author: bot });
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

test('retries add provider attempts without counting a Discord input twice', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2027, 0, 1) });
  let attempts = 0;
  const { agent, counter } = fixture(t, async req => {
    if (++attempts === 1) throw new Error('temporary');
    req.meter.sentMessages();
  });
  const turn = agent.processMessage(input, []);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(2_000);
  await turn;
  assert.deepEqual(counter.getLogs().map(log => [log.recv, log.sent]), [[1, 0], [0, 1]]);
  const [today] = counter.getDailyStats(1);
  assert.deepEqual([today.requests, today.recv, today.sent], [2, 1, 1]);
});

for (const end of ['voice leave', 'session clear']) {
  test(end + ' interrupts a pending retry before the next session action', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const voice = new AbortController();
    const failed = t.mock.fn();
    const sent: string[] = [];
    const { agent, errors } = fixture(t, async (request, data) => {
      sent.push(data[0].content);
      if (sent.length === 1) throw new Error('temporary');
      request.meter.sentMessages();
    });
    const turn = agent.processMessage({
      ...input, growth: { hints: [], failure: failed },
      ...(end === 'voice leave' && { kind: 'voice' as const, voice: { signal: voice.signal, failed, speak() {} } }),
    }, []);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sent, [input.content]);
    assert.equal(agent.messenger.activeRequest, undefined);
    let next: Promise<void>;
    if (end === 'voice leave') {
      next = agent.processMessage({ ...input, content: 'chat' }, []);
      voice.abort();
    } else {
      await agent.dispose();
      next = agent.deleteSession();
    }
    let finished = false;
    const result = Promise.all([turn, next]).then(() => { finished = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(finished, 'cancellation must complete without advancing the retry clock');
    t.mock.timers.tick(10_000);
    await result;
    assert.deepEqual(sent, end === 'voice leave' ? [input.content, 'chat'] : [input.content]);
    assert.equal(failed.mock.callCount(), 0);
    assert.deepEqual(errors, []);
  });
}

test('automatic learning starts before session routing and attachment downloads cannot reorder turns', async t => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', async () => {
    started.resolve();
    await finish.promise;
    return new Response('local attachment');
  });
  const seen: string[] = [];
  const { agent, root } = fixture(t, async (req, data) => {
    req.meter.sentMessages();
    seen.push(data[0].content);
    if (seen.length === 1) {
      assert.deepEqual(data[0], {
        channelId: '2', messageId: '11', replyToMessageId: '10', userId: '3',
        username: 'person', author: 'person', content: '質問', files: data[0].files,
      });
      const [file] = data[0].files!;
      assert.equal(fs.readFileSync(file, 'utf8'), 'local attachment');
    }
  });
  const growth = new GrowthChannels(root, '1', async () => null);
  const sessions: (string | undefined)[] = [];
  const ctx = {
    growth, agent: async () => {
      sessions.push(growth.forChannel('2').session('3'));
      return agent;
    }, filter: { shouldRespond: () => true },
    duplicate: () => false, model: 'default', temp: root,
  } as unknown as MessageContext;
  const msg = {
    ...input, author: { username: input.author, id: '3' }, client: { user: { id: '1' } }, guildId: '44',
    type: MessageType.Reply, reference: { messageId: '10' },
    attachments: new Map([['1', { name: 'test.txt', size: 16, url: 'mock', contentType: 'text/plain' }]]),
  };
  const first = receive(ctx, msg as unknown as Message);
  await started.promise;
  const second = receive(ctx, { ...msg, id: '12', content: '次の質問', attachments: new Map() } as unknown as Message);
  finish.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(seen, ['質問', '次の質問']);
  const profile = JSON.parse(fs.readFileSync(path.join(root, 'memory/1/2/3.json'), 'utf8'));
  assert.deepEqual(sessions, [profile.session, profile.session]);
  assert.deepEqual(profile.events.map((e: {id:string}) => e.id), ['11','12']);
  assert.equal(fs.readdirSync(root).some(name => name.startsWith('kaede-incoming-')), false);
});

test('model commands use the actual caller, shared scope and provider choices, switching only for new requests', async t => {
  const env = process.env;
  process.env = { ...env, BOT_ADMIN_IDS: '3' };
  t.after(() => { process.env = env; });
  const guild = {
    id: '44', available: true,
    members: { cache: { get: (id: string) => ({
      user: { id, bot: false }, permissionsIn: (channel: string) => ({ has: () => channel === input.channelId }),
    }) } },
  } as unknown as Guild;
  const seen: unknown[] = [];
  const answers: string[] = [];
  const { root, agent, errors } = fixture(t, async (request, data) => {
    seen.push([request.requesterId, request.model, request.effort]);
    assert.ok(!('slashCommand' in data[0]));
    const tool = copilotTools({ messenger: agent.messenger, request: () => request, model: request.model })
      .find(tool => tool.name === 'slash_command')!;
    const run = async (command: string, options = {}) => {
      const result = await tool.handler!({ command, ...options } as never, {} as never) as { textResultForLlm: string };
      answers.push(JSON.parse(result.textResultForLlm).message);
    };
    if (seen.length === 1) await run('/model set', { model_id: 'next' });
    else if (seen.length === 2) {
      await run('/scope');
      await run('/model list');
      await run('/model set', { model_id: 'unlisted' });
      await run('/model get');
      await run('/model set', { model_id: 'next', effort: 'high' });
      assert.equal(request.model, 'default');
    } else if (seen.length === 3) {
      await run('/model set', { effort: 'low' });
    } else await run('/model get');
    request.meter.sentMessages();
  });
  const models = t.mock.fn(async () => ({ models: [{ id: 'next', autocompleteLabel: 'Next' }], columns: [] }));
  const commands = {
    sessionScope: () => 'global', current: () => agent, providerType: 'codex', model: 'default', models,
  } as unknown as Commands;
  const ctx: Pick<MessageContext, 'agent' | 'commandFor' | 'model' | 'temp'> = {
    agent: async () => agent, model: 'default', temp: root,
    commandFor: (_, message, active) => commandForConversation(commands, guild, message, active),
  };
  await processConversation(ctx, { ...input, requesterId: '4', content: 'モデルを変えて' }, guild.id);
  await processConversation(ctx, { ...input, content: 'next に変更して' }, guild.id);
  await processConversation(ctx, { ...input, content: '推論を軽くして', kind: 'voice',
    voice: { signal: new AbortController().signal, speak() {}, failed() {} } }, guild.id);
  await processConversation(ctx, { ...input, requesterId: '4' }, guild.id);
  assert.deepEqual(errors, []);
  assert.deepEqual(seen, [['4', 'default', ''], ['3', 'default', ''], ['3', 'next', 'high'], ['4', 'next', 'low']]);
  assert.match(answers[0], /Bot 管理者/);
  assert.match(answers[1], /global/);
  assert.equal(answers[2], 'next');
  assert.match(answers[3], /一覧にない/);
  assert.match(answers[4], /default/);
  assert.match(answers[5], /全サーバー.*next.*high/);
  assert.match(answers[6], /low.*そのまま/);
  assert.match(answers[7], /next.*low/);
  assert.equal(models.mock.callCount(), 2);
});

test('slash commands cannot reuse authorization across a correction, cancellation or scheduled request', async t => {
  const first = t.mock.fn(async () => ({ message: 'first' }));
  const second = t.mock.fn(async () => ({ message: 'second' }));
  const controller = new AbortController();
  const request: ActiveRequest = {
    ...input, model: 'default', signal: controller.signal, slashCommand: first, queue: [],
    meter: { sent: 0, sentMessages() {} },
  };
  const run = () => runSlashCommand({ command: '/model get' }, request);
  acceptSteeredInput(request, { ...input, slashCommand: second });
  assert.equal((await run()).message, 'second');
  assert.equal(request.delivery, undefined);
  acceptSteeredInput(request, input);
  await assert.rejects(run(), /No active Discord/);
  request.slashCommand = first;
  for (const kind of ['schedule', 'command'] as const) {
    request.kind = kind;
    await assert.rejects(run(), /No active Discord/);
  }
  request.kind = undefined;
  controller.abort();
  await assert.rejects(run(), /abort/i);
  assert.equal(first.mock.callCount(), 0);
  assert.equal(second.mock.callCount(), 1);
});

test('Copilot and MCP expose the same voice controls with an optional interrupt flag', () => {
  const messenger = new DiscordMessenger({} as Client, input.channelId);
  const tools = copilotTools({ messenger, request: () => undefined, model: 'test' });
  const contracts = getDiscordToolContracts();
  const native = tools.find(t => t.name === 'send_message')!;
  const mcp = contracts.find(t => t.name === 'send_message')!;
  const fields = ['channelId', 'content', 'imagePath', 'interrupt', 'messageId'];
  assert.deepEqual(Object.keys((native.parameters as { shape: object }).shape).sort(), fields);
  assert.deepEqual(Object.keys(mcp.inputSchema.properties).sort(), fields);
  assert.deepEqual(mcp.inputSchema.required, ['channelId']);
  assert.equal((mcp.inputSchema.properties.interrupt as { type: string }).type, 'boolean');
  const stop = tools.find(t => t.name === 'stop_speaking')!;
  assert.deepEqual(Object.keys((stop.parameters as { shape: object }).shape), []);
  assert.deepEqual(contracts.find(t => t.name === 'stop_speaking')?.inputSchema.properties, {});
});

test('spoken turns and ordinary chat outside a call share history and reply in their original medium', async t => {
  const channel = Object.create(VoiceChannel.prototype);
  const delivered: { content: string; reply?: { messageReference: string } }[] = [];
  channel.send = async (payload: typeof delivered[number]) => {
    delivered.push(payload);
    return { id: String(100 + delivered.length), author: bot };
  };
  const client = { channels: { fetch: async () => channel }, user: bot } as unknown as Client;
  const discord = new DiscordTools(client);
  const messenger = new DiscordMessenger(client, input.channelId);
  const prompts: unknown[] = [], turns: unknown[] = [], receipts: unknown[] = [];
  const { root, agent, counter, errors } = fixture(t, async (request, data) => {
    prompts.push(...data);
    turns.push([request.kind, request.requesterId, request.model, request.voice?.sourceId]);
    if (turns.length === 3) request.voice!.clarification!('何時ごろ？', 'お昼');
    const content = request.voice?.irodori ? '[cheerful] <soft>返事3</soft>' : '返事' + turns.length;
    const args = { channelId: request.channelId, content };
    if (turns.length === 3) {
      messenger.activeRequest = request;
      const send = copilotTools({ messenger, request: () => request, model: request.model })
        .find(tool => tool.name === 'send_message')!;
      const result = await send.handler!(args as never, {} as never) as { textResultForLlm: string };
      receipts.push(JSON.parse(result.textResultForLlm));
    } else {
      const result = await discord.sendMessage(request.kind === 'voice' ? args : { ...args, messageId: input.id }, 'server');
      receipts.push(JSON.parse(result.content[0].text));
    }
  });
  await agent.setModel('selected');
  const growth = new GrowthChannels(root, '1', async () => null);
  observeReplies(client, (channel, user, source, id, answer) => growth.forChannel(channel).reply(user, source, id, answer));
  const routes: unknown[] = [];
  const ctx = {
    growth, model: 'default', temp: root, filter: { shouldRespond: () => true }, duplicate: () => false,
    agent: async (channel: string, guild: string, user: string) => {
      routes.push([channel, guild, user, growth.forChannel(channel).session(user)]);
      return agent;
    },
  } as unknown as MessageContext;
  const speak = t.mock.fn();
  const failed = t.mock.fn();
  const voice = { signal: new AbortController().signal, speak, failed };
  const first = { ...input, kind: 'voice' as const, voice, id: '9001', content: '大阪の天気は？' };
  await processConversation(ctx, first, '44');
  await receive(ctx, {
    ...input, author: { id: '3', username: 'person' }, type: MessageType.Default, client, guildId: '44',
    attachments: new Map(),
  } as unknown as Message);
  await processConversation(ctx, { ...first, voice: { ...voice, irodori: true }, id: '9002', content: '明日は？' }, '44');
  assert.deepEqual(errors, []);
  assert.deepEqual(turns, [
    ['voice', '3', 'selected', '9001'], [undefined, '3', 'selected', undefined], ['voice', '3', 'selected', '9002'],
  ]);
  assert.deepEqual(prompts[0], {
    kind: 'voice', channelId: '2', author: 'person', username: 'person', userId: '3', content: first.content,
  });
  assert.deepEqual(delivered.map(d => [d.content, d.reply?.messageReference]), [['返事2', input.id]]);
  const speechReceipt = { success: true, channelId: input.channelId, voiceQueued: true, messagesSent: 0, messageIds: [] };
  assert.deepEqual([receipts[0], receipts[2]], [speechReceipt, speechReceipt]);
  assert.deepEqual(speak.mock.calls.map(call => call.arguments), [['返事1'], ['[cheerful] <soft>返事3</soft>']]);
  assert.equal(failed.mock.callCount(), 0);
  assert.deepEqual(counter.getLogs().map(log => log.sent), [0, 1, 0]);
  const profile = JSON.parse(fs.readFileSync(path.join(root, 'memory/1/2/3.json'), 'utf8'));
  assert.ok(profile.session);
  assert.deepEqual(routes, Array(3).fill(['2', '44', '3', profile.session]));
  assert.match(profile.events[0].replyId, /^voice:/);
  assert.equal(profile.events[1].replyId, '101');
  assert.match(profile.events[2].replyId, /^voice:/);
  assert.notEqual(profile.events[0].replyId, profile.events[2].replyId);
  assert.deepEqual(profile.events.map((event: { id: string; answer: string }) =>
    [event.id, event.answer]), [
    ['9001', '返事1'], ['11', '返事2'], ['9002', '返事3'],
  ]);
  const restored = new GrowthChannels(root, '1', async () => null).forChannel('2');
  assert.deepEqual(restored.voiceHistory('3').map(e => e.turns.map(t => t.text)), [
    ['大阪の天気は？', '返事1'], ['明日は？', '何時ごろ？', 'お昼', '返事3'],
  ]);
});

test('a ready voice reply goes straight to playback before processing later speech or text', async t => {
  const events: string[] = [];
  const channel = Object.create(VoiceChannel.prototype);
  channel.send = async ({ content }: { content: string }) => {
    events.push('send ' + content);
    return { id: String(events.length), author: bot };
  };
  const client = { channels: { fetch: async () => channel } } as unknown as Client;
  const discord = new DiscordTools(client);
  const messenger = new DiscordMessenger(client, input.channelId);
  const started = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const { agent, counter, errors } = fixture(t, async (request, data) => {
    const content = data.map(item => item.content).join(',');
    events.push('turn ' + content);
    if (content === 'A') {
      started.resolve();
      await ready.promise;
    }
    const args = { channelId: request.channelId, content };
    if (content === 'B') {
      messenger.activeRequest = request;
      const send = copilotTools({ messenger, request: () => request, model: request.model })
        .find(tool => tool.name === 'send_message')!;
      await send.handler!(args as never, {} as never);
    } else {
      await discord.sendMessage(args, 'server');
    }
  });
  const voice = {
    signal: new AbortController().signal, failed: t.mock.fn(),
    speak(text: string) { events.push('speak ' + text); },
  };
  const first = agent.processMessage({ ...input, kind: 'voice', voice, content: 'A' }, []);
  await started.promise;
  const second = agent.processMessage({ ...input, id: '12', kind: 'voice', voice, content: 'B' }, []);
  const third = agent.processMessage({ ...input, id: '13', kind: 'voice', voice, content: 'C' }, []);
  const typed = agent.processMessage({ ...input, id: '14', content: 'D' }, []);
  ready.resolve();
  await Promise.all([first, second, third, typed]);
  assert.deepEqual(events, [
    'turn A', 'speak A',
    'turn B', 'speak B',
    'turn C', 'speak C',
    'turn D', 'send D',
  ]);
  assert.deepEqual(counter.getLogs().map(log => log.sent), [0, 0, 0, 1]);
  assert.equal(voice.failed.mock.callCount(), 0);
  assert.deepEqual(errors, []);
});

test('a tool failure without Growth is not mistaken for an intentionally silent voice turn', async t => {
  const { agent, errors } = fixture(t, async request => {
    request.toolStarted = true;
    agent.messenger.onToolFailure?.();
  });
  const voice = { signal: new AbortController().signal, speak: t.mock.fn(), failed: t.mock.fn(), silent: t.mock.fn() };
  await agent.processMessage({ ...input, kind: 'voice', voice }, []);
  assert.equal(voice.failed.mock.callCount(), 1);
  assert.equal(voice.silent.mock.callCount(), 0);
  assert.equal(voice.speak.mock.callCount(), 0);
  assert.deepEqual(errors, []);
});

test('voice replies never fetch chat, block the next turn, or retry after queueing, and record only successful playback', async t => {
  const fetch = t.mock.fn();
  const client = { channels: { fetch } } as unknown as Client;
  const observed = t.mock.fn();
  observeReplies(client, observed);
  const first = Promise.withResolvers<boolean>();
  const second = Promise.withResolvers<boolean>();
  const third = Promise.withResolvers<boolean>();
  const pending = [first, second, third];
  const speak = t.mock.fn((_text: string) => pending.shift()!.promise);
  const voice = { signal: new AbortController().signal, speak, failed: t.mock.fn(), silent: t.mock.fn() };
  const content = '声'.repeat(2100);
  const { agent, counter, errors } = fixture(t, async req => {
    await new DiscordTools(client).sendMessage({ channelId: req.channelId, content, messageId: '99' }, 'server');
    throw new Error('connection lost after queuing speech');
  });
  const typing = t.mock.method(agent.messenger, 'startTyping');
  for (const id of ['21', '22', '23']) await agent.processMessage({ ...input, id, kind: 'voice', voice }, []);
  assert.equal(speak.mock.callCount(), 3);
  assert.deepEqual(speak.mock.calls[0].arguments, [content]);
  assert.equal(observed.mock.callCount(), 0);
  first.resolve(true);
  second.resolve(false);
  third.reject(new Error('playback failed'));
  await Promise.allSettled([first.promise, second.promise, third.promise]);
  assert.equal(observed.mock.callCount(), 1);
  assert.deepEqual(observed.mock.calls[0].arguments.slice(0, 3), ['2', '3', '21']);
  assert.equal(observed.mock.calls[0].arguments[4], content);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(typing.mock.callCount(), 0);
  assert.equal(voice.failed.mock.callCount(), 0);
  assert.equal(voice.silent.mock.callCount(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(counter.getLogs().map(log => log.sent), [0, 0, 0]);
});

test('invalid, disconnected and attachment-only voice replies cannot fall back to chat', async t => {
  const fetch = t.mock.fn(), speak = t.mock.fn();
  const client = { channels: { fetch } } as unknown as Client;
  const controller = new AbortController();
  const voice = { signal: controller.signal, speak, failed: t.mock.fn(), sourceId: input.id };
  const reply = { channelId: input.channelId, content: '音声の返事' };
  const { counter } = fixture(t, async () => {});
  const request: ActiveRequest = {
    channelId: input.channelId, kind: 'voice', model: 'test', queue: [], meter: counter.startRequest('test', 1),
  };
  await assert.rejects(sendDiscordMessage(client, reply, request), /voice call/);
  request.voice = voice;
  await assert.rejects(sendDiscordMessage(client, { ...reply, channelId: '4' }, request), /channel/);
  await assert.rejects(sendDiscordMessage(client, { ...reply, imagePath: 'file.png' }, request), /imagePath/);
  await assert.rejects(sendDiscordMessage(client, { ...reply, content: ' ' }, request), /spoken content/);
  controller.abort();
  await assert.rejects(sendDiscordMessage(client, reply, request), { name: 'AbortError' });
  assert.equal(speak.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(request.voiceQueued, undefined);
  assert.equal(request.meter.sent, 0);
});

test('leaving cancels active and queued speech while the same participant can continue typing', async t => {
  const started = Promise.withResolvers<ActiveRequest>();
  const release = Promise.withResolvers<void>();
  const seen: string[] = [];
  const { agent, counter, errors } = fixture(t, async (req, data) => {
    seen.push(...data.map(d => d.content));
    if (req.kind === 'voice') {
      started.resolve(req);
      await release.promise;
      req.signal!.throwIfAborted();
    }
    req.meter.sentMessages();
  });
  const caller = new AbortController();
  const voice = { signal: caller.signal, speak: t.mock.fn(), failed: t.mock.fn() };
  const initial = agent.processMessage({ ...input, kind: 'voice', voice, content: '通話中' }, []);
  const active = await started.promise;
  const prepare = t.mock.fn(async () => {});
  const queued = agent.processMessage({ ...input, kind: 'voice', voice, id: '12', content: '待機中' }, [], [], prepare);
  const text = agent.processMessage({ ...input, id: '13', content: 'テキスト' }, []);
  assert.equal(active.voice?.signal, caller.signal);
  assert.equal(active.signal?.aborted, false);
  caller.abort();
  assert.equal(active.signal?.aborted, true);
  release.resolve();
  await Promise.all([initial, queued, text]);
  assert.deepEqual(seen, ['通話中', 'テキスト']);
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal(voice.speak.mock.callCount(), 0);
  assert.equal(voice.failed.mock.callCount(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(counter.getLogs().map(log => log.sent), [0, 1]);
  assert.equal(activeRequest('server'), undefined);
});

test('session clear cancels a pending attachment and cleans up earlier files without reporting a tool failure', async t => {
  const started = Promise.withResolvers<AbortSignal>();
  const send = t.mock.fn(async () => {});
  const { root, agent, errors } = fixture(t, send);
  const failure = t.mock.fn();
  const ctx = {
    agent: async () => agent, model: 'default', temp: root,
    growth: { forChannel: () => ({ record: () => ({ hints: [], withheld: true, failure }) }) },
  } as unknown as MessageContext;
  const attachments = new Map(['one', 'two', 'three'].map(url =>
    [url, { name: url + '.txt', size: 4, contentType: null, url }])) as unknown as Message['attachments'];
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, { signal }: { signal: AbortSignal }) => {
    if (url === 'one') return new Response('1234');
    started.resolve(signal);
    return new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const turn = processConversation(ctx, input, '4', attachments);
  const signal = await started.promise;
  assert.equal(fs.readdirSync(root).length, 1);
  await agent.dispose();
  assert.ok(signal.aborted);
  await Promise.all([turn, agent.deleteSession()]);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(failure.mock.callCount(), 0);
  assert.deepEqual(errors, []);
});

test('incoming files enforce a combined byte limit, clean partial downloads and leave provider state alone', async t => {
  const { root } = fixture(t, async () => {});
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('1234'));
  const file = { name: 'test.txt', size: 4, contentType: null, url: 'mock' };
  await assert.rejects(receiveAttachments(root, [file, { ...file, size: 32 * 1024 * 1024 }], [], [], new AbortController().signal), /32 MiB/);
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
    req.meter.sentMessages();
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

test('a deferred reply keeps its attachment until re-evaluated even if all follow-ups fail', async t => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const seen: string[][] = [];
  let released = 0;
  const { agent, errors, counter } = fixture(t, async (req, data) => {
    seen.push(data.map(item => item.content));
    if (seen.length === 1) {
      started.resolve();
      await finish.promise;
      deferReplyIfPending(req, { channelId: '2', content: 'held answer', imagePath: 'held.png' });
    } else {
      assert.equal(released, 0);
      req.meter.sentMessages();
    }
  });
  const first = agent.processMessage(input, ['held.png'], [], async () => async () => { released++; });
  await started.promise;
  const second = agent.processMessage(input, [], [], async () => { throw new Error('invalid attachment'); });
  finish.resolve();
  await Promise.all([first, second]);
  assert.equal(seen.length, 2);
  assert.match(seen[1][0], /imagePath: held.png\nheld answer/);
  assert.equal(released, 1);
  assert.deepEqual(errors, ['2:invalid attachment']);
  assert.equal(counter.getLogs().reduce((n, row) => n + row.recv, 0), 1);
});

test('an empty provider completion without a delivery, draft or question fails the turn', async t => {
  const failures: string[] = [];
  const { agent, errors } = fixture(t, async () => {});
  await agent.processMessage({ ...input, growth: { hints: [], failure: reason => failures.push(reason) } }, []);
  assert.deepEqual(failures, ['provider']);
  assert.deepEqual(errors, ['2:返信を送信できませんでした。']);
});

test('if the model omits send_message after a rejected join, deliver its reason once on the original post', async t => {
  const reason = '先に通常のボイスチャンネルに参加してください。';
  const channel = Object.create(TextChannel.prototype);
  const send = channel.send = t.mock.fn(async (_payload: { content: string; reply: { messageReference: string } }) =>
    ({ id: '999', author: bot }));
  const client = { channels: { fetch: async () => channel } } as unknown as Client;
  const { agent, errors, counter } = fixture(t, async request => {
    await runSlashCommand({ command: '/voice join' }, request);
  });
  agent.messenger.sendMessage = (channelId, content, messageId) =>
    sendDiscordMessage(client, { channelId, content, messageId }, agent.messenger.activeRequest);
  const join = t.mock.fn(async () => ({ message: reason, delivered: false }));
  await agent.processMessage({ ...input, content: '通話に参加して', slashCommand: join }, []);
  assert.equal(join.mock.callCount(), 1);
  assert.equal(send.mock.callCount(), 1);
  const [reply] = send.mock.calls[0].arguments;
  assert.equal(reply.content, reason);
  assert.equal(reply.reply.messageReference, input.id);
  assert.deepEqual(errors, []);
  assert.deepEqual(counter.getLogs().map(row => row.sent), [1]);
});

test('a join fallback cannot duplicate a delivered reply or leak into a correction or voice turn', async t => {
  const slashCommand = async () => ({ message: '参加できませんでした。' });
  let turn = 0;
  const { agent, errors } = fixture(t, async request => {
    await runSlashCommand({ command: '/voice join' }, request);
    if (++turn === 1) request.meter.sentMessages();
    if (turn === 2) {
      acceptSteeredInput(request, { ...input, id: '12', content: 'やっぱりいいよ' });
      assert.equal(request.commandFallback, undefined);
      request.questionAsked = true;
    }
  });
  const send = t.mock.fn<Messenger['sendMessage']>();
  agent.messenger.sendMessage = send;
  await agent.processMessage({ ...input, slashCommand }, []);
  await agent.processMessage({ ...input, slashCommand }, []);
  await agent.processMessage({ ...input, slashCommand, kind: 'voice',
    voice: { signal: new AbortController().signal, speak() {}, failed() {} } }, []);
  assert.equal(turn, 3);
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(errors, []);
});

test('a partial Discord delivery is counted once, cannot be replayed and fails the turn', async t => {
  const channel = Object.create(TextChannel.prototype);
  let sends = 0;
  channel.send = async () => {
    if (++sends === 2) throw new Error('failed part 2');
    return { id: '999', author: bot };
  };
  const discord = new DiscordTools({ channels: { fetch: async () => channel } } as unknown as Client);
  const failures: string[] = [];
  const { agent, errors, counter } = fixture(t, async req => {
    const send = () => discord.sendMessage({ channelId: req.channelId, content: 'x'.repeat(2100) }, 'server');
    await assert.rejects(send(), /failed part/);
    await assert.rejects(send(), /Partial reply/);
    throw new Error('stream closed');
  });
  await agent.processMessage({ ...input, growth: { hints: [], failure: reason => failures.push(reason) } }, []);
  assert.equal(sends, 2);
  assert.equal(counter.getLogs()[0].sent, 1);
  assert.deepEqual(failures, ['provider']);
  assert.deepEqual(errors, ['2:返信の一部しか送信できませんでした。']);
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
    return { id: String(sent.length), author: bot };
  };
  const client = { channels: { fetch: async () => channel } } as unknown as Client;
  const messenger = new DiscordMessenger(client, '2');
  const discord = new DiscordTools(client);
  const content = 'あ'.repeat(1999) + '🍁' + '明日'.repeat(550);
  const { agent, counter, errors } = fixture(t, async req => {
    messenger.activeRequest = req;
    const receipt = (...messageIds: string[]) => ({
      success: true, messagesSent: messageIds.length, channelId: '2', messageId: messageIds[0], messageIds,
      username: bot.username, userId: bot.id,
    });
    const send = copilotTools({ messenger, request: () => req, model: 'test' }).find(tool => tool.name === 'send_message')!;
    const args = { channelId: '2', content, messageId: '11', imagePath: 'test.png' };
    const native = await send.handler!(args as never, {} as never) as { textResultForLlm: string };
    assert.deepEqual(JSON.parse(native.textResultForLlm), receipt('1', '2'));
    const result = await discord.sendMessage(args, 'server');
    assert.deepEqual(JSON.parse(result.content[0].text), receipt('3', '4'));
    assert.deepEqual(await messenger.sendMessage('2', undefined, undefined, 'test.png'), receipt('5'));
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

test('Copilot and MCP history distinguish the current bot from people, other bots and webhooks', async () => {
  const channel = Object.create(TextChannel.prototype);
  const attachment = { name: 'test.png', url: 'https://example.org/test.png', size: 42 };
  const reply = {
    id: '1000000000000000001', author: bot, type: MessageType.Reply, reference: { messageId: '11' },
    createdAt: new Date(0), content: '回答', attachments: [attachment],
  };
  const messages = [
    reply,
    { ...reply, id: '12', author: { ...bot, id: '4' } },
    { ...reply, id: '13', webhookId: '9' },
    { ...reply, id: '11', author: { id: '3', username: 'person', bot: false }, type: MessageType.Default },
  ];
  channel.messages = { fetch: async () => messages };
  const client = { user: bot, channels: { fetch: async () => channel } } as unknown as Client;
  const messenger = new DiscordMessenger(client, '2');
  const read = copilotTools({ messenger, request: () => undefined, model: 'test' }).find(tool => tool.name === 'get_messages')!;
  const args = { channelId: '2', limit: 4 };
  const native = await read.handler!(args as never, {} as never) as { textResultForLlm: string };
  const mcp = await new DiscordTools(client).getMessages(args);
  const nativeHistory = JSON.parse(native.textResultForLlm);
  const mcpHistory = JSON.parse(mcp.content[0].text);
  for (const history of [nativeHistory, mcpHistory]) {
    assert.equal(history.length, 4);
    for (const [index, message] of messages.entries()) {
      const entry = history[index];
      assert.equal(entry.channelId, '2');
      assert.equal(entry.messageId, message.id);
      assert.equal(entry.id, message.id);
      assert.equal(entry.username, message.author.username);
      assert.equal(entry.userId, message.author.id);
      assert.equal(entry.isSelf, index === 0);
      assert.equal(entry.replyToMessageId, index === 3 ? undefined : '11');
    }
  }
  assert.equal(nativeHistory[0].author, bot.username);
  assert.deepEqual(mcpHistory[0].author, bot);
  assert.deepEqual(mcpHistory[0].attachments, [attachment]);
});

test('a corrected reply that gets deferred clears the earlier failed send and is delivered once', async t => {
  const channel = Object.create(TextChannel.prototype);
  const sent: string[] = [], failures: string[] = [];
  channel.send = async ({ content }: { content: string }) => {
    sent.push(content);
    return { id: '123', author: bot };
  };
  const discord = new DiscordTools({ channels: { fetch: async () => channel } } as unknown as Client);
  let turns = 0;
  const { agent, errors, counter } = fixture(t, async request => {
    if (++turns === 1) {
      await assert.rejects(discord.sendMessage({ channelId: '9', content: 'answer' }, 'server'), /channel/);
      assert.equal(request.sendFailed, true);
      void agent.processMessage({ ...input, id: '12', content: 'follow-up' }, []);
    }
    await discord.sendMessage({ channelId: '2', content: 'answer' }, 'server');
  });
  await agent.processMessage({ ...input, growth: { hints: [], failure: reason => failures.push(reason) } }, []);
  assert.equal(turns, 2);
  assert.deepEqual(sent, ['answer']);
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
  assert.deepEqual(counter.getLogs().map(log => log.sent), [0, 1]);
});

test('a provider disconnect waits for all in-flight Discord receipts before reporting success', async t => {
  const channel = Object.create(TextChannel.prototype);
  const started = Promise.withResolvers<void>();
  const receipts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let calls = 0;
  channel.send = async () => {
    const index = calls++;
    if (calls === 2) started.resolve();
    await receipts[index].promise;
    return { id: String(index), author: bot };
  };
  const discord = new DiscordTools({ channels: { fetch: async () => channel } } as unknown as Client);
  const sends: Promise<unknown>[] = [];
  const failures: string[] = [];
  const { agent, errors, counter } = fixture(t, async request => {
    request.toolStarted = true;
    for (const content of ['one', 'two']) sends.push(discord.sendMessage({ content, channelId: '2' }, 'server'));
    await started.promise;
    throw new Error('stream disconnected');
  });
  let complete = false;
  const turn = agent.processMessage({ ...input, growth: { hints: [], failure: reason => failures.push(reason) } }, [])
    .then(() => { complete = true; });
  await started.promise;
  receipts[1].resolve();
  await sends[1];
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(complete, false);
  assert.deepEqual(errors, []);
  receipts[0].resolve();
  await Promise.all([turn, ...sends]);
  assert.deepEqual(failures, []);
  assert.deepEqual(errors, []);
  assert.deepEqual(counter.getLogs().map(log => log.sent), [2]);
});

for (const end of ['timeout', 'dispose']) {
  test('a stalled Discord receipt stops waiting on ' + end + ' without replaying the reply', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const channel = Object.create(TextChannel.prototype);
    const started = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<void>();
    let calls = 0;
    channel.send = async () => {
      calls++;
      started.resolve();
      await receipt.promise;
      return { id: '123', author: bot };
    };
    const discord = new DiscordTools({ channels: { fetch: async () => channel } } as unknown as Client);
    let delivery: Promise<unknown>;
    const { agent, errors, counter } = fixture(t, async () => {
      delivery = discord.sendMessage({ channelId: '2', content: 'x'.repeat(2100) }, 'server');
      await started.promise;
    });
    const turn = agent.processMessage(input, []);
    await started.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(errors, []);
    if (end === 'dispose') await agent.dispose();
    else t.mock.timers.tick(10_000);
    await turn;
    if (end === 'dispose') assert.deepEqual(errors, []);
    else assert.match(errors[0], /送信を確認できません/);
    assert.equal(counter.getLogs().length, 1);
    assert.equal(counter.getLogs()[0].sent, 0);
    receipt.resolve();
    await assert.rejects(delivery!, /abort/i);
    assert.equal(calls, 1);
    assert.equal(counter.getLogs()[0].sent, 1);
  });
}

test('a failed draft delivery reports the original request once, without retaining later users', async t => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const failures: string[] = [];
  const { agent, errors } = fixture(t, async req => {
    if (req.kind === 'draft') return;
    if (req.requesterId !== '3') return req.meter.sentMessages();
    started.resolve();
    await finish.promise;
    deferReplyIfPending(req, { channelId: '2', content: 'held answer' });
  });
  const first = agent.processMessage({ ...input, growth: { hints: [], failure: reason => failures.push(reason) } }, []);
  await started.promise;
  const second = agent.processMessage(input, [], [], async () => { throw new Error('unavailable'); });
  const third = agent.processMessage({ ...input, requesterId: '4' }, []);
  finish.resolve();
  await Promise.all([first, second, third]);
  assert.deepEqual(errors, ['2:unavailable', '2:返信を送信できませんでした。']);
  assert.deepEqual(failures, ['provider']);
});
