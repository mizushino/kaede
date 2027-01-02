import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  ApplicationCommandOptionType, ChannelType, InteractionContextType, MessageFlags, MessageType, PermissionFlagsBits,
  type AutocompleteInteraction, type ChatInputCommandInteraction, type Client, type Guild, type Message, VoiceChannel,
} from 'discord.js';
import { PromptLoader } from '../src/core/prompts.js';
import type { Agent } from '../src/core/bot.js';
import { logger } from '../src/core/logger.js';
import { queueSpeech, type IncomingMessage, type VoiceTurn } from '../src/core/messages.js';
import { buildIncomingMessagePrompt } from '../src/core/prompt_helpers.js';
import { hasDiscordOutcome, type ActiveRequest } from '../src/core/queue_state.js';
import { runSlashCommand } from '../src/core/tool_actions.js';
import { commandForConversation } from '../src/discord/commands/conversation.js';
import { observeReplies, sendDiscordMessage } from '../src/discord/delivery.js';
import { complete, definitions, dispatch } from '../src/discord/commands/index.js';
import type { Commands } from '../src/discord/commands/types.js';
import { VoiceChat } from '../src/discord/voice/chat.js';
import { irodoriTranscript } from '../src/discord/voice/irodori.js';
import type { connectVoice } from '../src/discord/voice/transport.js';
import { createSpeech, LocalASR, type Speech } from '../src/discord/voice/speech.js';
import { askDiscordQuestion } from '../src/discord/questions.js';
import { processConversation, receive, type MessageContext } from '../src/discord/messages.js';
import { ResponseFilter } from '../src/discord/response_filter.js';
import { GrowthChannels } from '../src/growth/store.js';
import { mockRefreshableTimers } from './fixtures/voice_timers.js';

type Warmup = NonNullable<ConstructorParameters<typeof VoiceChat>[4]>;

const joined = '🎙️ **通話に参加しました**';

function playback(voice: VoiceTurn, ...args: Parameters<VoiceTurn['speak']>) {
  const receipt = queueSpeech(voice, ...args);
  assert.equal(receipt.status, 'queued');
  return receipt.finished;
}

function fixture(t: TestContext, warmup?: Warmup, prepare?: ConstructorParameters<typeof VoiceChat>[5]) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-chat-'));
  fs.writeFileSync(path.join(workspace, 'config.json'), '{"language":"ja","replyStyle":"natural"}');
  fs.writeFileSync(path.join(workspace, 'personality.md'), 'わかばです。');
  const client = Object.assign(new EventEmitter(), { user: { id: '99' } });
  const guild = { id: '123', voiceStates: { cache: new Map() } };
  const send = t.mock.fn(async (_options: { content: string; allowedMentions: { parse: string[] } }) => {});
  const channel = { id: '456', type: ChannelType.GuildVoice, guild, joinable: true, speakable: true, send } as unknown as VoiceChannel;
  function move(id: string, target: VoiceChannel | null = channel, { mute = false, bot = id === '99' } = {}) {
    const member = { id, user: { id, username: 'user-' + id, bot } };
    const before = guild.voiceStates.cache.get(id) ?? { guild, id, member, channel: null, channelId: null };
    const after = { guild, id, member, channel: target, channelId: target?.id ?? null, mute };
    if (target) guild.voiceStates.cache.set(id, after);
    else guild.voiceStates.cache.delete(id);
    client.emit('voiceStateUpdate', before, after);
  }
  for (const id of ['1', '2', '3', '99']) move(id);
  const previous = process.env;
  process.env = { ...previous, CONFIG_DIR: workspace, AGENT_MODEL: 'chat', BOT_ADMIN_IDS: '3', GROWTH_MODEL: 'private' };
  const speech: Speech = {
    forVoice() { return this; },
    ready: t.mock.fn(async () => {}),
    transcribe: t.mock.fn(async (pcm: Buffer) => pcm.toString()),
    synthesize: t.mock.fn(async (text: string) => Buffer.from(irodoriTranscript(text))),
    async stream(text, signal, emit) { emit(await speech.synthesize(text, signal)); },
    close: t.mock.fn(),
  };
  const played: string[] = [];
  const transport = {
    ready: t.mock.fn(async () => {}),
    resumeListening: t.mock.fn(),
    play: t.mock.fn(async (audio: AsyncIterable<Buffer>, signal: AbortSignal, onStart?: () => void) => {
      for await (const pcm of audio) {
        signal.throwIfAborted();
        onStart?.();
        onStart = undefined;
        played.push(pcm.toString());
      }
    }),
    destroy: t.mock.fn(), stopUser: t.mock.fn(),
  };
  let hooks!: Parameters<typeof connectVoice>[1];
  const connect = t.mock.fn<typeof connectVoice>((_, callbacks) => {
    hooks = callbacks;
    return transport;
  });
  const conversation = t.mock.fn<ConstructorParameters<typeof VoiceChat>[1]>(async message => {
    message.voice.speak('返事' + message.content + '。');
  });
  const createVoice = () => new VoiceChat(client as unknown as Client, conversation, speech, connect, warmup, prepare);
  let voice = createVoice();
  t.after(() => {
    voice.close();
    process.env = previous;
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const ctx = { voice, promptLoader: new PromptLoader(workspace), sessionScope: () => 'server' } as unknown as Commands;
  function restart() {
    voice.close();
    voice = createVoice();
    ctx.voice = voice;
  }
  const memberPermissions = (id: string) => ({ has: (permission: bigint) => id === '1' && permission === PermissionFlagsBits.ManageGuild });
  async function choices(query = '', id = '3') {
    let result: { name: string; value: string }[] = [];
    await complete(ctx, {
      commandName: 'voice', guild, user: { id }, memberPermissions: memberPermissions(id),
      options: { getSubcommand: () => 'set', getFocused: () => query },
      respond: async (options: typeof result) => { result = options; },
    } as unknown as AutocompleteInteraction);
    return result.map(choice => choice.value);
  }
  const defer = t.mock.fn(async () => {});
  const edit = t.mock.fn(async (_content: string) => {});
  async function command(sub: string, id = '1', server = guild, origin?: VoiceChannel, value?: number | string) {
    let output = '';
    const check = ({ flags }: { flags: number }) => assert.equal(flags, MessageFlags.Ephemeral);
    await dispatch(ctx, {
      commandName: 'voice', guild: server, user: { id },
      memberPermissions: memberPermissions(id),
      channel: origin, options: {
        getSubcommand: () => sub,
        getInteger: (name: string) => name === (sub === 'volume' ? 'percent' : 'page') ? value ?? null : null,
        getString: (name: string) => name === 'voice' ? value : null,
      },
      deferReply: async (options: any) => { check(options); await defer(); },
      reply: async (options: any) => {
        check(options);
        if (ctx.voice) assert.deepEqual(options.allowedMentions, { parse: [] });
        output = options.content;
      },
      editReply: async ({ content, allowedMentions }: { content: string; allowedMentions: unknown }) => {
        assert.deepEqual(allowedMentions, { parse: [] });
        await edit(content);
        output = content;
      },
    } as unknown as ChatInputCommandInteraction);
    return output;
  }
  const setVoice = (value: string, id = '3', server = guild) => command('set', id, server, undefined, value);
  const setVolume = (value: number, id = '3', server = guild) => command('volume', id, server, undefined, value);
  const talk = (text: string, id = '1') => hooks.utterance(id, Buffer.from(text), undefined, performance.now());
  return { ctx, client, guild, channel, send, move, restart, command, choices, setVoice, setVolume, workspace, speech, connect, transport,
    get voice() { return voice; }, get hooks() { return hooks; }, conversation, played, talk, defer, edit };
}

function seedLegacyOptOut(f: ReturnType<typeof fixture>, user: string) {
  const file = path.join(f.workspace, 'voice-opt-outs.json');
  fs.writeFileSync(file, JSON.stringify({ [f.guild.id]: [user] }));
  f.restart();
  return file;
}

function callChat(t: TestContext, f: ReturnType<typeof fixture>) {
  process.env.RESPONSE_MODE = 'mention';
  const filter = new ResponseFilter(f.workspace);
  const text = t.mock.fn(async (_message: IncomingMessage) => {});
  const seen = new Set<string>();
  const guild = {
    ...f.guild, available: true,
    members: { cache: { get: (id: string) => ({ user: { id, bot: id === '99' }, permissionsIn: () => ({ has: () => false }) }) } },
  } as unknown as Guild;
  const ctx: MessageContext = {
    filter, voice: f.voice, model: 'chat', temp: f.workspace,
    agent: async () => ({ processMessage: text } as unknown as Agent),
    commandFor: (_, input, agent, invitation) => commandForConversation(f.ctx, guild, input, agent, invitation),
    duplicate(id: string) {
      if (seen.has(id)) return true;
      seen.add(id);
      return false;
    },
  };
  let id = 100;
  const post = (content: string, user = '1', extra = {}) => receive(ctx, {
    id: String(id++), type: MessageType.Default, guildId: f.guild.id, guild: f.guild, client: f.client,
    channel: f.channel, channelId: f.channel.id, author: { id: user, username: 'user-' + user, bot: user === '99' },
    attachments: new Map(), mentions: { users: new Map() }, content, ...extra,
  } as unknown as Message);
  const react = t.mock.fn(async (_emoji: string) => {});
  const mention = { mentions: { users: new Map([['99', f.client.user]]) }, react };
  function request(signal = new AbortController().signal): ActiveRequest {
    const [last] = text.mock.calls.at(-1)!.arguments;
    return {
      channelId: last.channelId, requesterId: last.requesterId, slashCommand: last.slashCommand,
      model: 'chat', signal, queue: [], meter: { sent: 0, sentMessages() {} },
    };
  }
  const join = (turn = request()) => runSlashCommand({ command: '/voice join' }, turn);
  return { post, text, filter, react, mention, join, request };
}

test('only a tool call joins voice, regardless of how the invitation was phrased', async t => {
  const f = fixture(t);
  const { post, text, react, mention, join, request } = callChat(t, f);
  const fromText = { ...mention, channelId: '789', channel: { id: '789' }, id: '1000' };
  await post('<@99> 通話に参加して', '2', fromText);
  await post('<@99> 通話に参加して', '2', fromText);
  assert.equal(text.mock.callCount(), 1);
  assert.equal(f.connect.mock.callCount(), 0);
  const turn = request();
  assert.deepEqual(await Promise.all([join(turn), join(turn)]), Array(2).fill({ message: joined, delivered: true }));
  assert.ok(hasDiscordOutcome(turn));
  assert.equal(f.connect.mock.calls[0].arguments[0], f.channel);
  assert.equal(f.hooks.allowed('2'), true);
  f.move('3', { ...f.channel, id: '888' } as VoiceChannel);
  await post('ちょっと相談したいから、こっちのVC来られる？ <@!99>', '3', mention);
  const second = request();
  assert.match((await join(second)).message, /別の通話/);
  assert.equal(hasDiscordOutcome(second), false);
  assert.deepEqual(react.mock.calls.map(c => c.arguments[0]), ['🎙️', '❌']);
  assert.equal(f.connect.mock.callCount(), 1);
  assert.equal(f.transport.destroy.mock.callCount(), 0);
  assert.equal(f.send.mock.callCount(), 0);
  await post('こんにちは', '2');
  await setImmediate();
  assert.deepEqual(f.played, ['返事こんにちは。']);
});

test('the voice tool cannot follow a caller to a different channel or act after cancellation', async t => {
  const f = fixture(t);
  const { post, mention, join, request } = callChat(t, f);
  await post('<@99> こっち来て', '2', mention);
  f.move('2', { ...f.channel, id: '888' } as VoiceChannel);
  assert.match((await join()).message, /移動/);
  f.move('2', null);
  await post('<@99> 通話に来て', '2', mention);
  f.move('2');
  assert.match((await join()).message, /先に通常/);
  await post('<@99> おいで', '2', mention);
  await assert.rejects(join(request(AbortSignal.abort())), /abort/i);
  assert.equal(f.connect.mock.callCount(), 0);
  const cancel = new AbortController();
  f.transport.ready.mock.mockImplementationOnce(async () => { cancel.abort(); });
  assert.match((await join(request(cancel.signal))).message, /中止/);
  assert.equal(f.transport.destroy.mock.callCount(), 1);
  assert.equal(await f.command('join'), joined);
});

test('a plain invitation follows watch settings and still requires the model to request a join', async t => {
  const f = fixture(t);
  const { post, filter, text, react, join } = callChat(t, f);
  const invite = () => post('通話に参加して', '2', { react });
  await invite();
  assert.equal(text.mock.callCount(), 0);
  filter.setOverride(f.channel.id, 'all');
  await invite();
  assert.equal(text.mock.callCount(), 1);
  assert.equal(f.connect.mock.callCount(), 0);
  assert.deepEqual(await join(), { message: joined, delivered: true });
  assert.equal(f.connect.mock.calls[0].arguments[0], f.channel);
  f.voice.leave(f.guild.id);
  filter.setOverride(f.channel.id, 'keyword', ['わかば']);
  await invite();
  assert.equal(text.mock.callCount(), 1);
  await post('わかば、一緒に話そうよ', '2', { react });
  assert.equal(text.mock.callCount(), 2);
  assert.equal((await join()).delivered, true);
  assert.deepEqual(react.mock.calls.map(call => call.arguments[0]), ['🎙️', '🎙️']);
});

test('the join tool rejects quotes, reply pings and posts aimed at others even in watch all', async t => {
  const f = fixture(t);
  const { post, filter, text, react, mention, join } = callChat(t, f);
  const invite = '<@99> 通話に来て';
  filter.setOverride(f.channel.id, 'all');
  await post('通話に来て', '1', { ...mention, type: MessageType.Reply });
  assert.match((await join()).message, /メンション/);
  await post('<@88> 通話に来て', '1', mention);
  assert.match((await join()).message, /メンション/);
  await post('> ' + invite, '1', mention);
  assert.match((await join()).message, /メンション/);
  await post(invite, '1', { react });
  assert.match((await join()).message, /メンション/);
  await post('> 通話に参加して', '1', { react });
  assert.match((await join()).message, /メンション/);
  await post('<@88> 通話に来て', '1', { react, mentions: { users: new Map([['88', {}]]) } });
  assert.match((await join()).message, /メンション/);
  await post(invite, '99', mention);
  await post(invite, '1', { ...mention, webhookId: '555' });
  filter.setOverride(f.channel.id, 'off');
  await post(invite, '1', mention);
  assert.equal(text.mock.callCount(), 6);
  assert.equal(react.mock.callCount(), 0);
  assert.equal(f.connect.mock.callCount(), 0);
});

test('tool invitations require ordinary voice membership and preserve legacy opt-outs', async t => {
  const f = fixture(t);
  const file = seedLegacyOptOut(f, '2');
  const { post, react, mention, join } = callChat(t, f);
  const invite = async (id: string) => {
    await post('<@99> 一緒にVCで話そうよ', id, mention);
    return join();
  };
  f.move('3', { ...f.channel, id: '888', type: ChannelType.GuildStageVoice } as unknown as VoiceChannel);
  await invite('4');
  await invite('3');
  assert.match((await invite('2')).message, /停止/);
  assert.equal(f.connect.mock.callCount(), 0);
  react.mock.mockImplementationOnce(async () => { throw new Error('Missing permissions'); });
  await invite('1');
  assert.equal(f.hooks.allowed('1'), true);
  await invite('2');
  assert.equal(f.hooks.allowed('2'), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { [f.guild.id]: ['2'] });
  assert.deepEqual(react.mock.calls.map(c => c.arguments[0]), ['❌', '❌', '❌', '🎙️', '❌']);
  assert.equal(f.conversation.mock.callCount(), 0);
});

test('voice settings and disconnect via the tool use the same administrator policy as manual commands', async t => {
  const f = fixture(t);
  const { post, mention, request } = callChat(t, f);
  await f.command('join');
  const fromText = { ...mention, channelId: '789' };
  const volume = { command: '/voice volume', percent: 60 };
  await post('<@99> 音量を60%にして', '1', fromText);
  assert.match((await runSlashCommand(volume, request())).message, /管理者/);
  assert.match((await runSlashCommand({ command: '/voice leave' }, request())).message, /管理者/);
  assert.equal(f.transport.destroy.mock.callCount(), 0);
  await post('<@99> 音量を60%にして', '3', fromText);
  assert.match((await runSlashCommand(volume, request())).message, /60%/);
  assert.match((await runSlashCommand({ command: '/voice status' }, request())).message, /60%/);
  await runSlashCommand({ command: '/voice leave' }, request());
  assert.equal(f.transport.destroy.mock.callCount(), 1);
});

test('a muted participant can type during playback and get a single spoken reply with the original source', async t => {
  const f = fixture(t);
  f.move('2', f.channel, { mute: true });
  await f.command('join');
  const { post, text } = callChat(t, f);
  const playing = Promise.withResolvers<void>();
  f.transport.play.mock.mockImplementationOnce(async (_audio, signal) => {
    playing.resolve();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  });
  f.talk('最初の質問');
  await playing.promise;
  const attachments = new Map([['file', { name: 'photo.png' }]]);
  const reply = { id: '555', type: MessageType.Reply, reference: { messageId: '444' }, attachments };
  await post('これは何', '2', reply);
  await post('これは何', '2', reply);
  await setImmediate();
  assert.equal(f.conversation.mock.callCount(), 2);
  const [turn, guild, files] = f.conversation.mock.calls[1].arguments;
  assert.equal(guild, '123');
  assert.equal(files, attachments);
  assert.deepEqual([turn.id, turn.replyToMessageId, turn.requesterId, turn.author, turn.channelId, turn.kind, turn.content],
    ['555', '444', '2', 'user-2', '456', 'voice', 'これは何']);
  assert.ok(turn.voice.typed && turn.voice.irodori);
  assert.equal((f.speech.transcribe as any).mock.callCount(), 1);
  assert.deepEqual(f.played, ['返事これは何。']);
  assert.match(await f.command('status', '2'), /ミュート.*再生しました/);
  assert.equal(text.mock.callCount(), 0);
  assert.equal(f.send.mock.callCount(), 0);
  f.move('2', null);
  assert.equal(turn.voice.signal.aborted, true);
  assert.equal(queueSpeech(turn.voice, '遅れた返事').status, 'unavailable');
});

test('only enrolled participants in the connected channel route to voice, even with a shared session', async t => {
  const f = fixture(t);
  seedLegacyOptOut(f, '3');
  const { post, text, filter } = callChat(t, f);
  filter.setOverride(f.channel.id, 'all');
  filter.setOverride('999', 'all');
  const ready = Promise.withResolvers<void>();
  f.transport.ready.mock.mockImplementationOnce(() => ready.promise);
  const joining = f.command('join');
  await setImmediate();
  await post('接続中');
  ready.resolve();
  await joining;
  await post('別チャンネル', '1', { channel: { id: '999' }, channelId: '999' });
  await post('別サーバー', '1', { guildId: '888' });
  await post('認識停止中', '3');
  await post('通話外', '4');
  await post('Bot', '99');
  await post('Webhook', '1', { webhookId: '5' });
  await post('通話中');
  f.voice.leave(f.guild.id);
  await post('通話終了後');
  assert.deepEqual(f.conversation.mock.calls.map(c => c.arguments[0].content), ['通話中']);
  assert.deepEqual(text.mock.calls.map(c => c.arguments[0].content),
    ['接続中', '別チャンネル', '別サーバー', '認識停止中', '通話外', '通話終了後']);
});

test('call chat honors explicit watch modes and only accepted input refreshes the idle timer', async t => {
  mockRefreshableTimers(t);
  const f = fixture(t);
  await f.command('join');
  const { post, filter, text } = callChat(t, f);
  const mentioned = { mentions: { users: new Map([['99', f.client.user]]) } };
  t.mock.timers.tick(599_000);
  await post('マイクなし');
  await setImmediate();
  t.mock.timers.tick(1000);
  assert.equal(f.transport.destroy.mock.callCount(), 0);
  filter.setOverride(f.channel.id, 'mention');
  await post('対象外');
  await post('呼びかけ', '1', mentioned);
  filter.setOverride(f.channel.id, 'keyword', ['質問']);
  await post('対象外');
  await post('質問です');
  await setImmediate();
  t.mock.timers.tick(599_000);
  const react = t.mock.fn(async () => {});
  await post('!watch off', '3', { react });
  assert.equal(react.mock.callCount(), 1);
  await post('停止中', '1', mentioned);
  t.mock.timers.tick(1000);
  assert.equal(f.transport.destroy.mock.callCount(), 1);
  assert.deepEqual(f.conversation.mock.calls.map(c => c.arguments[0].content), ['マイクなし', '呼びかけ', '質問です']);
  assert.equal(text.mock.callCount(), 0);
});

test('only the original participant can answer a spoken clarification in chat, in the same voice history', async t => {
  const f = fixture(t);
  await f.command('join');
  const { post, filter, text } = callChat(t, f);
  const client = f.client as unknown as Client;
  const growth = new GrowthChannels(f.workspace, '99', async () => null);
  observeReplies(client, (channel, user, source, id, answer) => growth.forChannel(channel).reply(user, source, id, answer));
  const agent: Pick<Agent, 'model' | 'processMessage'> = {
    model: 'test',
    async processMessage(message) {
      const { channelId, requesterId, kind, voice } = message;
      if (requesterId !== '1') return;
      const request = {
        kind, channelId, requesterId, voice: { ...voice!, sourceId: message.id },
        model: 'test', queue: [], meter: { sent: 0, sentMessages() {} },
      };
      const result = await askDiscordQuestion(client, request, { question: 'どの地域ですか？' }, { timeoutMs: 1000 });
      if (result.answer === '東京！') await sendDiscordMessage(client, { channelId, content: '[calm] 晴れです。' }, request);
    },
  };
  f.conversation.mock.mockImplementation((...args) =>
    processConversation({ growth, agent: async () => agent as Agent, model: 'test', temp: f.workspace }, ...args));
  const question = post('明日の天気は？');
  await setImmediate();
  assert.deepEqual(f.played, ['どの地域ですか？']);
  await post('大阪', '2');
  filter.setOverride(f.channel.id, 'off');
  await post('北海道');
  filter.setOverride(f.channel.id, 'mention');
  await post('東京！');
  await question;
  await setImmediate();
  assert.deepEqual(f.played, ['どの地域ですか？', '晴れです。']);
  assert.deepEqual(growth.forChannel(f.channel.id).voiceHistory('1').map(event => event.turns.map(turn => turn.text)),
    [['明日の天気は？', 'どの地域ですか？', '東京！', '晴れです。']]);
  assert.equal(f.conversation.mock.callCount(), 2);
  assert.equal(text.mock.callCount(), 0);
});

test('voice is optional, guild-only, checks permissions and listens to the humans present in the call', async t => {
  const f = fixture(t);
  const item = (await definitions(f.ctx)).find(x => x.name === 'voice')!;
  assert.deepEqual(item.contexts, [InteractionContextType.Guild]);
  assert.deepEqual(item.options?.map(s => s.name), ['join', 'leave', 'status', 'set', 'volume', 'history']);
  const set = item.options?.find(s => s.name === 'set');
  assert.equal(set?.type, ApplicationCommandOptionType.Subcommand);
  assert.doesNotMatch(set.description, /外部音声合成 API 専用/);
  const option = set.options?.[0];
  assert.equal(option?.type, ApplicationCommandOptionType.String);
  assert.equal(option.name, 'voice');
  assert.equal(option.required, true);
  assert.equal(option.autocomplete, true);
  assert.equal(option.max_length, 100);
  assert.deepEqual(await f.choices(), ['custom']);
  assert.match(await f.setVoice('voice1'), /未登録.*\.voice\/references\/.*再起動/);
  assert.match(await f.command('join', '8'), /先に/);
  assert.match(await f.command('join', '99'), /先に/);
  assert.match(await f.voice.join({ ...f.channel, speakable: false } as VoiceChannel, '1'), /権限/);
  assert.equal(f.connect.mock.callCount(), 0);
  assert.equal(await f.command('join'), joined);
  assert.equal(f.hooks.allowed('1'), true);
  assert.equal(f.hooks.allowed('2'), true);
  assert.equal(f.hooks.allowed('3'), true);
  assert.equal(f.hooks.allowed('99'), false);
  assert.deepEqual([...f.hooks.participants()].sort(), ['1', '2', '3']);
  assert.match(await f.command('status', '2'), /オン/);
  assert.match(await f.command('stop', '3'), /コマンド一覧/);
  for (const id of ['1', '2']) assert.match(await f.command('leave', id), /権限/);
  assert.deepEqual([...f.hooks.participants()].sort(), ['1', '2', '3']);
  assert.equal(f.transport.destroy.mock.callCount(), 0);
  f.move('3', null);
  assert.match(await f.command('leave', '3'), /終了|退出/);
  assert.equal(f.transport.destroy.mock.callCount(), 1);
  assert.deepEqual([...f.hooks.participants()], []);
  assert.match(await f.command('status', '2'), /通話していません/);
  assert.equal(fs.existsSync(path.join(f.workspace, 'voice-opt-outs.json')), false);
  f.ctx.voice = undefined;
  assert.equal((await definitions(f.ctx)).some(x => x.name === 'voice'), false);
  assert.match(await f.command('join'), /無効/);
});

test('a failed join acknowledgement never starts listening or clears a prior opt-out', async t => {
  const f = fixture(t);
  const file = seedLegacyOptOut(f, '2');
  const fail = async () => { throw new Error('Unknown interaction'); };
  f.defer.mock.mockImplementationOnce(fail);
  await assert.rejects(f.command('join'), /Unknown interaction/);
  assert.equal(f.connect.mock.callCount(), 0);
  assert.equal(f.transport.resumeListening.mock.callCount(), 0);
  assert.equal(await f.command('join'), joined);
  assert.equal(f.hooks.allowed('2'), false);
  f.defer.mock.mockImplementationOnce(fail);
  await assert.rejects(f.command('join', '2'), /Unknown interaction/);
  assert.equal(f.hooks.allowed('2'), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { [f.guild.id]: ['2'] });
  assert.equal(f.edit.mock.callCount(), 1);
});

test('pending join acknowledgements cannot outlive an admin leave, departure or shutdown', async t => {
  const f = fixture(t);
  for (const cancel of [
    () => f.command('leave', '3'),
    () => { f.move('1', null); f.move('1'); },
    () => f.client.emit('guildUnavailable', f.guild),
    () => f.voice.close(),
  ]) {
    const ack = Promise.withResolvers<void>();
    f.defer.mock.mockImplementationOnce(() => ack.promise);
    const joining = f.command('join');
    await setImmediate();
    assert.equal(f.connect.mock.callCount(), 0);
    await cancel();
    ack.resolve();
    assert.match(await joining, /中止|終了/);
    assert.equal(f.connect.mock.callCount(), 0);
  }
});

test('a delayed resumption cannot opt a user back in after the room was replaced', async t => {
  const f = fixture(t);
  seedLegacyOptOut(f, '2');
  await f.command('join');
  const ack = Promise.withResolvers<void>();
  f.defer.mock.mockImplementationOnce(() => ack.promise);
  const joining = f.command('join', '2');
  await setImmediate();
  assert.equal(f.hooks.allowed('2'), false);
  f.hooks.disconnected();
  await f.command('join');
  ack.resolve();
  assert.match(await joining, /中止/);
  assert.equal(f.hooks.allowed('2'), false);
});

test('a failed join receipt retries only the private response', async t => {
  const f = fixture(t);
  f.edit.mock.mockImplementationOnce(async () => { throw new Error('delivery failed'); });
  assert.equal(await f.command('join'), joined);
  assert.deepEqual(f.edit.mock.calls.map(call => call.arguments[0]), [joined, joined]);
  assert.equal(f.connect.mock.callCount(), 1);
  assert.equal(f.transport.resumeListening.mock.callCount(), 1);
});

test('voice waits for the connection and enrolls whoever is present when it becomes ready', async t => {
  const f = fixture(t);
  const ready = Promise.withResolvers<void>();
  f.transport.ready.mock.mockImplementationOnce(() => ready.promise);
  const start = t.mock.fn(() => recognition(t, '早すぎる音声'));
  f.speech.startRecognition = start;
  const joining = f.command('join');
  await setImmediate();
  assert.equal(f.send.mock.callCount(), 0);
  assert.match(await f.command('join', '2'), /接続中/);
  for (const id of ['1', '2', '3']) {
    assert.equal(f.hooks.allowed(id), false);
    assert.equal(f.hooks.startRecognition!(id), undefined);
    f.talk('接続前', id);
  }
  f.move('3', null);
  f.move('4');
  ready.resolve();
  assert.equal(await joining, joined);
  assert.deepEqual([...f.hooks.participants()].sort(), ['1', '2', '4']);
  assert.equal(start.mock.callCount(), 0);
  assert.equal(f.conversation.mock.callCount(), 0);
  assert.equal(f.send.mock.callCount(), 0);
});

test('voice join confirms privately without posting in the call chat', async t => {
  const f = fixture(t);
  f.ctx.learning = true;
  f.send.mock.mockImplementation(async () => { throw new Error('Missing permissions'); });
  assert.equal(await f.command('join'), joined);
  assert.equal(f.hooks.allowed('2'), true);
  f.talk('こんにちは', '2');
  await setImmediate();
  assert.deepEqual(f.played, ['返事こんにちは。']);
  assert.equal(f.send.mock.callCount(), 0);
});

test('a muted mic is reported in status without extending the join confirmation', async t => {
  const f = fixture(t);
  f.move('1', f.channel, { mute: true });
  assert.equal(await f.command('join'), joined);
  assert.match(await f.command('status'), /ミュート/);
  assert.equal(await f.command('join', '2'), joined);
  assert.equal(f.send.mock.callCount(), 0);
});

test('a late human joins after notice, while bots, other channels and mute updates do not trigger notices', async t => {
  const f = fixture(t);
  await f.command('join');
  const other = { ...f.channel, id: '789' } as VoiceChannel;
  f.move('4', other);
  f.move('5', f.channel, { bot: true });
  await setImmediate();
  assert.equal(f.hooks.allowed('4'), false);
  assert.equal(f.hooks.allowed('5'), false);
  assert.equal(f.send.mock.callCount(), 0);

  const notice = Promise.withResolvers<void>();
  f.send.mock.mockImplementationOnce(() => notice.promise);
  f.move('4');
  f.move('4', f.channel, { mute: true });
  f.move('4');
  await setImmediate();
  assert.equal(f.send.mock.callCount(), 1);
  const { content, allowedMentions } = f.send.mock.calls[0].arguments[0];
  assert.deepEqual(allowedMentions, { parse: [] });
  assert.match(content, /途中参加者.*全員が対象/);
  assert.match(content, /GROWTH.*学習用 AI/);
  assert.match(content, /管理者.*\/voice leave.*Bot.*退出/);
  assert.equal(f.hooks.allowed('4'), false);
  f.talk('案内前', '4');
  f.talk('Bot', '5');
  notice.resolve();
  await setImmediate();
  assert.equal(f.conversation.mock.callCount(), 0);
  assert.equal(f.hooks.allowed('4'), true);
  f.talk('こんにちは', '4');
  await setImmediate();
  const { requesterId, voice } = f.conversation.mock.calls[0].arguments[0];
  assert.equal(requesterId, '4');
  f.move('4', f.channel, { mute: true });
  f.move('4');
  await setImmediate();
  assert.equal(f.send.mock.callCount(), 1);
  assert.equal(voice.signal.aborted, false);
  f.move('4', other);
  assert.equal(voice.signal.aborted, true);
  assert.equal(f.hooks.allowed('4'), false);
  f.move('4');
  await setImmediate();
  assert.equal(f.send.mock.callCount(), 2);
  assert.equal(f.hooks.allowed('4'), true);
  f.talk('戻りました', '4');
  await setImmediate();
  assert.equal(f.conversation.mock.calls[1].arguments[0].voice.signal.aborted, false);
});

test('late notice completion cannot bring back a departed or opted-out participant', async t => {
  const f = fixture(t);
  seedLegacyOptOut(f, '5');
  await f.command('join');
  const notice = Promise.withResolvers<void>();
  f.send.mock.mockImplementation(() => notice.promise);
  f.move('4');
  f.move('5');
  f.move('6');
  await setImmediate();
  assert.equal(f.send.mock.callCount(), 1);
  f.move('4', null);
  notice.resolve();
  await setImmediate();
  assert.deepEqual([...f.hooks.participants()].sort(), ['1', '2', '3', '6']);
  f.talk('退出済み', '4');
  f.talk('認識オフ', '5');
  await setImmediate();
  assert.equal(f.conversation.mock.callCount(), 0);
});

test('a failed late notice leaves the newcomer out while the original participants can keep talking', async t => {
  const f = fixture(t);
  await f.command('join');
  f.send.mock.mockImplementationOnce(async () => { throw new Error('private diagnostic'); });
  f.move('4');
  await setImmediate();
  assert.equal(f.send.mock.callCount(), 1);
  assert.equal(f.hooks.allowed('4'), false);
  assert.equal(f.hooks.allowed('2'), true);
  f.talk('対象外', '4');
  f.talk('聞こえますか', '2');
  await setImmediate();
  assert.deepEqual(f.conversation.mock.calls.map(c => c.arguments[0].requesterId), ['2']);
  assert.equal(f.transport.destroy.mock.callCount(), 0);
});

test('a legacy opt-out survives mute changes, re-entry and a restart until that user explicitly rejoins', async t => {
  const f = fixture(t);
  const file = seedLegacyOptOut(f, '2');
  await f.command('join');
  f.move('2', f.channel, { mute: true });
  f.move('2');
  f.move('2', null);
  f.move('2');
  await f.command('join', '3');
  await setImmediate();
  assert.equal(f.hooks.allowed('2'), false);
  assert.match(await f.command('status', '2'), /オフ/);
  assert.equal(f.send.mock.callCount(), 0);
  f.restart();
  await f.command('join');
  assert.equal(f.hooks.allowed('1'), true);
  assert.equal(f.hooks.allowed('2'), false);
  f.talk('認識オフ', '2');
  await setImmediate();
  assert.equal(f.conversation.mock.callCount(), 0);
  assert.equal(await f.command('join', '2'), joined);
  assert.equal(f.hooks.allowed('2'), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
  f.talk('再開', '2');
  await setImmediate();
  assert.deepEqual(f.played, ['返事再開。']);
  await f.command('leave', '3');
  await f.command('join');
  assert.equal(f.hooks.allowed('2'), true);
});

test('a guild manager can end just that call when no bot admins are set, preserving legacy preferences', async t => {
  const f = fixture(t);
  const file = seedLegacyOptOut(f, '2');
  const saved = fs.readFileSync(file, 'utf8');
  delete process.env.BOT_ADMIN_IDS;
  await f.command('join');
  assert.equal(f.hooks.allowed('2'), false);
  const first = f.hooks;
  const other = { id: '789', voiceStates: { cache: new Map() } };
  const channel = { ...f.channel, id: '987', guild: other };
  for (const id of ['1', '2']) {
    other.voiceStates.cache.set(id, { ...f.guild.voiceStates.cache.get(id), guild: other, channel, channelId: channel.id });
  }
  await f.command('join', '1', other);
  assert.equal(f.hooks.allowed('2'), true);
  assert.match(await f.command('status', '2'), /オフ/);
  assert.match(await f.command('leave', '3'), /権限/);
  assert.equal(first.allowed('1'), true);
  await f.command('leave', '1');
  assert.equal(first.allowed('1'), false);
  assert.equal(f.hooks.allowed('2'), true);
  assert.equal(f.transport.destroy.mock.callCount(), 1);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
});

test('a failed legacy opt-out removal keeps the user excluded and unreadable preferences block automatic capture on restart', async t => {
  const f = fixture(t);
  const file = seedLegacyOptOut(f, '2');
  await f.command('join');
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.match(await f.command('join', '2'), /停止設定/);
  f.move('2', null);
  f.move('2');
  await setImmediate();
  assert.equal(f.hooks.allowed('2'), false);
  assert.equal(f.hooks.allowed('1'), true);
  f.restart();
  assert.match(await f.command('join'), /停止設定/);
  assert.equal(f.connect.mock.callCount(), 1);
});

test('voice volume controls local playback during a call and validates the percentage and admin rights', async t => {
  const f = fixture(t);
  const item = (await definitions(f.ctx)).find(x => x.name === 'voice')!;
  const volume = item.options?.find(s => s.name === 'volume');
  assert.equal(volume?.type, ApplicationCommandOptionType.Subcommand);
  const option = volume.options?.[0];
  assert.equal(option?.type, ApplicationCommandOptionType.Integer);
  assert.equal(option.name, 'percent');
  assert.equal(option.required, true);
  assert.equal(option.min_value, 1);
  assert.equal(option.max_value, 100);
  await f.command('join');
  assert.equal(f.hooks.volume?.(), 100);
  assert.match(await f.setVolume(75, '1'), /権限/);
  for (const value of [0, 101, 1.5]) assert.match(await f.setVolume(value), /整数/);
  assert.equal(f.hooks.volume?.(), 100);
  assert.match(await f.setVolume(75), /75%/);
  assert.match(await f.command('status'), /ローカル.*75%/);
  assert.equal(f.hooks.volume?.(), 75);
  assert.equal(f.connect.mock.callCount(), 1);
  assert.equal(f.transport.destroy.mock.callCount(), 0);
  delete process.env.BOT_ADMIN_IDS;
  assert.match(await f.setVolume(1, '2'), /権限/);
  assert.match(await f.setVolume(1, '1'), /1%/);
  assert.equal(f.hooks.volume?.(), 1);
  assert.match(await f.setVolume(100, '1'), /100%/);
  assert.equal(f.hooks.volume?.(), 100);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.workspace, 'volumes.json'), 'utf8')), {});
});

test('voice history is private and scoped to the requester and the selected voice channel even after leaving', async t => {
  const f = fixture(t);
  assert.match(await f.command('history'), /GROWTH/);
  const calls: string[][] = [];
  f.ctx.voiceHistory = (channel, user) => {
    calls.push([channel, user]);
    if (user !== '1') return [];
    return [
      { at: 1, reviewed: true, turns: [{ role: 'user', text: '前の質問' }] },
      { at: 2, reviewed: false, turns: [{ role: 'user', text: '最近の質問' }, { role: 'assistant', text: '答え' }] },
    ];
  };
  assert.match(await f.command('history', '2'), /まだありません/);
  const other = { id: '789', type: ChannelType.GuildVoice } as VoiceChannel;
  assert.match(await f.command('history', '1', f.guild, other), /振り返り待ち.*最近の質問.*答え.*振り返り済み.*前の質問/s);
  f.guild.voiceStates.cache.delete('1');
  assert.match(await f.command('history'), /チャットで実行/);
  assert.match(await f.command('history', '1', f.guild, f.channel), /最近の質問/);
  assert.deepEqual(calls, [['456', '2'], ['789', '1'], ['456', '1']]);
  assert.equal(f.connect.mock.callCount(), 0);
  assert.equal(f.conversation.mock.callCount(), 0);
});

test('long voice histories paginate without splitting emoji, interpreting mentions or escaping the transcript', async t => {
  const f = fixture(t);
  f.ctx.voiceHistory = () => [{ at: 0, reviewed: false, turns: [
    { role: 'user', text: '``` @everyone' }, { role: 'assistant', text: '🌱'.repeat(2000) + '最後' },
  ] }];
  const pages = await Promise.all([1, 2, 3].map(page => f.command('history', '1', f.guild, f.channel, page)));
  for (const text of pages) {
    assert.ok(text.length <= 2000 && text.isWellFormed());
    assert.equal(text.match(/```/g)?.length, 2);
    assert.doesNotMatch(text, /@everyone/);
  }
  assert.equal(pages.join('').match(/🌱/gu)?.length, 2000);
  assert.match(pages[2], /最後/);
  assert.match(await f.command('history', '1', f.guild, f.channel, 4), /1〜3/);
});

test('local Irodori sends tagged speech without remote notices or changes to stored API voices', async t => {
  const f = fixture(t);
  const voices = path.join(f.workspace, 'voices.json');
  fs.writeFileSync(voices, '{"123":"voice2"}');
  f.restart();
  const synthesis = t.mock.method(f.speech, 'synthesize');
  assert.match(await f.command('status'), /GPU・CPU 自動選択/);
  Object.assign(f.speech, { localModel: 'PDD4', localDevice: 'GPU' });
  assert.equal(await f.command('join'), joined);
  assert.match(await f.command('status'), /ローカル合成.*Irodori-TTS v5 PDD4 \/ GPU）/);
  Object.assign(f.speech, { localDevice: 'CPU' });
  assert.match(await f.command('status'), /ローカル合成.*Irodori-TTS v5 PDD4 \/ CPU）/);
  assert.match(await f.setVoice('voice1'), /ローカル.*未登録/);
  assert.deepEqual(JSON.parse(fs.readFileSync(voices, 'utf8')), { '123': 'voice2' });
  f.move('4');
  await setImmediate();
  assert.doesNotMatch(f.send.mock.calls[0].arguments[0].content, /外部の音声合成 API/);
  const line = '[shy] <soft>おかえり。</soft>';
  f.conversation.mock.mockImplementationOnce(async ({ voice }) => { await playback(voice, line); });
  f.talk('ただいま');
  await setImmediate();
  assert.equal(f.conversation.mock.calls[0].arguments[0].voice.irodori, true);
  f.talk('次');
  await setImmediate();
  assert.deepEqual(synthesis.mock.calls.map(call => call.arguments[0]), [line, '[calm] 返事次。']);
  assert.deepEqual(f.played, ['おかえり。', '返事次。']);
});

test('local references are selected per guild, separately from API presets, and reset to custom', async t => {
  const f = fixture(t);
  const remote = path.join(f.workspace, 'voices.json');
  const local = path.join(f.workspace, 'local-voices.json');
  fs.writeFileSync(remote, '{"123":"voice2"}');
  const other = { id: '789', voiceStates: { cache: new Map() } };
  const spoken: string[] = [];
  Object.assign(f.speech, { localVoices: ['あおい', 'voice2'], localDevice: 'CPU' });
  f.speech.forVoice = voice => ({
    synthesize: f.speech.synthesize,
    async stream(text, signal, emit) {
      spoken.push(voice);
      await f.speech.stream(text, signal, emit);
    },
  });
  f.restart();
  const status = await f.command('status', '3');
  assert.match(status, /ローカル合成.*CPU.*custom.*100%/);
  assert.match(status, /登録済みの参照音声.*あおい.*voice2/);
  assert.doesNotMatch(status, /\.voice\/|voice3/);
  assert.deepEqual(await f.choices(), ['custom', 'あおい', 'voice2']);
  assert.deepEqual(await f.choices('', '1'), []);
  assert.doesNotMatch(await f.command('status', '1'), /あおい|voice2/);
  assert.match(await f.setVoice('あおい', '2'), /権限/);
  assert.equal(fs.existsSync(local), false);
  assert.match(await f.setVoice('あおい'), /設定しました/);
  for (const name of ['voice3', 'あおい.wav', 'VOICE2', '../voice2', 'voice2\n']) {
    assert.match(await f.setVoice(name), /未登録/);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(local, 'utf8')), { '123': 'あおい' });
  f.restart();
  assert.match(await f.command('status'), /CPU.*あおい.*100%/);
  assert.match(await f.command('status', '1', other), /CPU.*custom.*100%/);
  assert.equal(await f.command('join'), joined);
  for (const voice of ['あおい', 'voice2', 'custom']) {
    if (voice !== 'あおい') assert.match(await f.setVoice(voice), /設定しました/);
    f.talk(voice);
    await setImmediate();
  }
  assert.deepEqual(spoken, ['あおい', 'voice2', 'custom']);
  assert.deepEqual(JSON.parse(fs.readFileSync(local, 'utf8')), {});
  assert.deepEqual(JSON.parse(fs.readFileSync(remote, 'utf8')), { '123': 'voice2' });
});

test('local voice search filters before limiting results and never formats names as mentions', async t => {
  const f = fixture(t);
  const special = 'テスト`**@everyone**';
  const names = [special, ...Array.from({ length: 30 }, (_, i) => 'あ'.repeat(80) + i), 'すずか 春'];
  Object.assign(f.speech, { localVoices: names, forVoice: () => f.speech });
  assert.equal((await f.choices()).length, 25);
  assert.deepEqual(await f.choices('ずか'.normalize('NFD')), ['すずか 春']);
  assert.match(await f.setVoice('すずか 春'.normalize('NFD')), /すずか 春/);
  assert.equal(f.voice.currentVoice(f.guild.id), 'すずか 春');
  assert.doesNotMatch(await f.setVoice(special), /@everyone|テスト`/);
  const summary = await f.command('status', '3');
  assert.match(summary, /テスト｀\*\*＠everyone/);
  assert.doesNotMatch(summary, /@everyone|テスト`/);
  assert.match(summary, /ほか \d+ 件.*\/voice set/);
  assert.ok(summary.length <= 2000);
  delete process.env.BOT_ADMIN_IDS;
  assert.deepEqual(await f.choices('春', '1'), ['すずか 春']);
  assert.deepEqual(await f.choices('春', '2'), []);
});

test('a removed reference falls back to custom until the voice returns or the admin resets it', async t => {
  const f = fixture(t);
  const file = path.join(f.workspace, 'local-voices.json');
  fs.writeFileSync(file, '{"123":"voice1"}');
  Object.assign(f.speech, { localVoices: ['voice2'] });
  f.speech.forVoice = voice => {
    if (voice !== 'custom') throw new Error('missing reference');
    return f.speech;
  };
  f.restart();
  assert.match(await f.command('status'), /custom.*100%/);
  await f.command('join');
  f.talk('テスト');
  await setImmediate();
  assert.deepEqual(f.played, ['返事テスト。']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { '123': 'voice1' });
  Object.assign(f.speech, { localVoices: undefined });
  f.restart();
  assert.match(await f.setVoice('custom'), /設定しました/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
});

test('remote synthesis is disclosed to later arrivals and keeps the same private join confirmation', async t => {
  const f = fixture(t);
  Object.assign(f.speech, { remoteVoice: 'custom' });
  assert.equal(await f.command('join'), joined);
  assert.equal(await f.command('join', '2'), joined);
  assert.equal(f.send.mock.callCount(), 0);
  f.move('4');
  await setImmediate();
  assert.equal(f.send.mock.callCount(), 1);
  assert.match(f.send.mock.calls[0].arguments[0].content, /外部の音声合成 API/);
  assert.deepEqual(f.played, []);
  assert.equal(f.conversation.mock.callCount(), 0);
});

test('failure to synthesize the first reply is reported privately and later replies still play', async t => {
  const f = fixture(t);
  await f.command('join');
  const synthesize = f.speech.synthesize;
  f.speech.synthesize = async () => { throw new Error('private diagnostic'); };
  f.talk('最初');
  await setImmediate();
  const status = await f.command('status');
  assert.match(status, /音声合成に失敗/);
  assert.doesNotMatch(status, /private/);
  assert.deepEqual(f.played, []);
  f.speech.synthesize = synthesize;
  f.talk('テスト');
  await setImmediate();
  assert.deepEqual(f.played, ['返事テスト。']);
  assert.doesNotMatch(await f.command('status'), /失敗/);
});

test('joining and rejoining are silent and the first utterance gets a reply immediately', async t => {
  const f = fixture(t);
  const synthesize = t.mock.method(f.speech, 'synthesize');
  await f.command('join');
  await f.command('join');
  await f.command('leave', '3');
  await f.command('join');
  assert.equal(f.connect.mock.callCount(), 2);
  assert.equal(synthesize.mock.callCount(), 0);
  assert.equal(f.transport.play.mock.callCount(), 0);
  f.talk('最初');
  await setImmediate();
  assert.equal(synthesize.mock.callCount(), 1);
  assert.deepEqual(f.played, ['返事最初。']);
});

test('voice status shows the sharing scope while join stays the same', async t => {
  const f = fixture(t);
  f.ctx.sessionScope = () => 'global';
  assert.equal(await f.command('join'), joined);
  assert.match(await f.command('status'), /global.*別のサーバー/);
  f.ctx.sessionScope = () => 'server';
  assert.match(await f.command('status'), /このサーバーのほかのチャンネル/);
  f.ctx.sessionScope = () => 'channel';
  assert.match(await f.command('status'), /ボイスチャンネル内のチャット/);
});

test('voice warms the actual channel only on call start and explicit re-enrollment', async t => {
  const pending = Promise.withResolvers<void>();
  const warmup = t.mock.fn<Warmup>(() => pending.promise);
  const warn = t.mock.method(logger, 'warn', () => {});
  const f = fixture(t, warmup);
  seedLegacyOptOut(f, '2');
  await f.command('join', '1', f.guild, { id: '789' } as VoiceChannel);
  await f.command('join');
  await f.command('join', '3');
  f.move('4');
  await setImmediate();
  assert.equal(f.hooks.allowed('4'), true);
  assert.equal(warmup.mock.callCount(), 1);
  await f.command('join', '2');
  assert.deepEqual(warmup.mock.calls.map(c => c.arguments.slice(0, 3)), [
    ['456', '123', '1'], ['456', '123', '2'],
  ]);
  assert.equal(f.conversation.mock.callCount(), 0);
  assert.deepEqual(f.played, []);
  f.talk('最初');
  await setImmediate();
  assert.deepEqual(f.played, ['返事最初。']);
  const [first, second] = warmup.mock.calls.map(c => c.arguments[3]);
  assert.equal(first, f.conversation.mock.calls[0].arguments[0].voice.signal);
  f.move('1', null);
  assert.ok(first.aborted);
  assert.ok(!second.aborted);
  f.move('1');
  await f.voice.join(f.channel, '1');
  assert.equal(warmup.mock.callCount(), 3);
  const rejoined = warmup.mock.calls[2].arguments[3];
  assert.ok(!rejoined.aborted);
  f.voice.close();
  assert.ok(second.aborted && rejoined.aborted);
  pending.reject(new Error('cancelled'));
  await setImmediate();
  assert.equal(warn.mock.callCount(), 0);
});

test('voice warmup errors stay private and do not interrupt joining or speaking', async t => {
  const warn = t.mock.method(logger, 'warn', () => {});
  const f = fixture(t, (_channel, _guild, user) => {
    if (user === '1') throw new Error('private diagnostic');
    return Promise.reject(new Error('private diagnostic'));
  });
  seedLegacyOptOut(f, '2');
  for (const user of ['1', '2']) {
    assert.equal(await f.command('join', user), joined);
    assert.doesNotMatch(await f.command('status', user), /失敗|private/);
    f.talk('テスト', user);
    await setImmediate();
  }
  assert.deepEqual(f.played, ['返事テスト。', '返事テスト。']);
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), [
    ['[Voice] AI セッションの事前準備に失敗しました。'],
    ['[Voice] AI セッションの事前準備に失敗しました。'],
  ]);
});

function useRemoteSpeech(t: TestContext, f: ReturnType<typeof fixture>, root?: string) {
  const bodies: { input: string; voice: string; voice_caption?: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (options.method === 'GET') {
      assert.equal(url, 'https://voice.invalid/v1/models');
      return Response.json({ data: [{ id: 'irodori-tts' }] });
    }
    assert.equal(url, 'https://voice.invalid/v1/audio/speech');
    bodies.push(JSON.parse(options.body as string));
    return new Response(Uint8Array.of(1, 0), { headers: { 'Content-Type': 'audio/pcm' } });
  });
  t.mock.method(LocalASR.prototype, 'ready', async () => {});
  const remote = createSpeech({ VOICE_API_BASE_URL: 'https://voice.invalid/v1', VOICE_API_VOICE: 'voice3' }, root);
  Object.assign(f.speech, remote, { transcribe: f.speech.transcribe });
  f.restart();
  f.conversation.mock.mockImplementation(async message => { await playback(message.voice, message.content); });
  return bodies;
}

test('Irodori sends each tagged sentence separately and plays the whole reply once', async t => {
  const f = fixture(t);
  const bodies = useRemoteSpeech(t, f);
  await f.command('join');
  const first = '[shy] 今日は<emphasis>本当に</emphasis>ありがとう。';
  const second = '[pause] <whisper>ここだけの話だけど、すごく嬉しかったんだ。</whisper>';
  const line = first + second;
  f.conversation.mock.mockImplementationOnce(async message => { await playback(message.voice, line); });
  f.talk('どうだった？');
  await setImmediate();
  await f.setVoice('voice2');
  f.talk('次の返事。');
  await setImmediate();
  assert.equal(f.conversation.mock.calls[0].arguments[0].voice.irodori, true);
  assert.deepEqual(bodies.map(({ voice, input }) => [voice, input]), [
    ['voice3', first], ['voice3', second], ['voice2', '[calm] 次の返事。'],
  ]);
  assert.equal(f.played.length, 3);
  assert.equal(f.transport.play.mock.callCount(), 2);
});

test('Irodori synthesizes a short opening and the next sentence in one request', async t => {
  const f = fixture(t);
  const bodies = useRemoteSpeech(t, f);
  await f.command('join');
  f.talk('はい。いますよ。');
  await setImmediate();
  assert.deepEqual(bodies.map(body => body.input), ['[calm] はい。いますよ。']);
  assert.equal(f.played.length, 1);
});

test('voice sends a single request for 100 code points including delivery and scope tags', async t => {
  const f = fixture(t);
  const bodies = useRemoteSpeech(t, f);
  await f.command('join');
  const input = '[shy] <soft>' + '𠮷'.repeat(80) + '。</soft>';
  assert.equal(Array.from(input).length, 100);
  f.talk(input);
  await setImmediate();
  assert.deepEqual(bodies.map(body => body.input), [input]);
  assert.equal(f.played.length, 1);
});

test('voice set is admin-only, works outside calls and persists per guild without changing the bot default', async t => {
  const f = fixture(t);
  useRemoteSpeech(t, f);
  assert.deepEqual(await f.choices(), ['custom', 'voice1', 'voice2', 'voice3']);
  assert.match(await f.setVoice('あおい'), /候補/);
  f.guild.voiceStates.cache.delete('3');
  const other = { id: '789', voiceStates: { cache: new Map() } };
  assert.match(await f.command('status', '3'), /voice3/);
  assert.match(await f.setVoice('voice2', '1'), /権限/);
  assert.match(await f.setVoice('voice4'), /候補/);
  assert.match(await f.command('status', '3'), /voice3/);
  assert.match(await f.setVoice('voice2'), /voice2/);
  assert.match(await f.setVolume(70), /70%/);
  assert.match(await f.command('status', '1'), /voice2.*70%/);
  assert.match(await f.command('status', '1', other), /voice3.*100%/);
  delete process.env.BOT_ADMIN_IDS;
  assert.match(await f.setVoice('voice1', '2', other), /権限/);
  assert.match(await f.setVoice('voice1', '1', other), /voice1/);
  assert.equal(f.connect.mock.callCount(), 0);
  f.restart();
  assert.match(await f.command('status', '3'), /voice2.*70%/);
  assert.match(await f.command('status', '1', other), /voice1.*100%/);
  assert.match(await f.setVoice('voice3', '1'), /voice3/);
  await f.command('join');
  assert.equal(f.hooks.volume?.(), 70);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.workspace, 'voices.json'), 'utf8')), { '789': 'voice1' });
});

test('voice changes apply to the next reply, with one preset for all tagged chunks', async t => {
  const f = fixture(t);
  const bodies = useRemoteSpeech(t, f);
  await f.command('join');
  await f.setVoice('voice1');
  const playing = Promise.withResolvers<void>();
  f.transport.play.mock.mockImplementationOnce(async audio => {
    for await (const pcm of audio) {
      f.played.push(pcm.toString());
      await playing.promise;
    }
  });
  const first = 'あ'.repeat(88) + '！';
  f.talk('[cheerful] ' + first + '聞こえる？');
  await setImmediate();
  assert.equal(bodies.length, 2);
  assert.equal(f.played.length, 1);
  await f.setVoice('custom');
  playing.resolve();
  await setImmediate();
  assert.equal(f.played.length, 2);
  assert.equal(f.transport.play.mock.callCount(), 1);
  f.talk('次です。');
  await setImmediate();
  for (const preset of ['voice2', 'voice3']) {
    await f.setVoice(preset);
    f.talk('こんにちは！聞こえる？');
    await setImmediate();
  }
  assert.deepEqual(bodies.map(({ voice, input }) => [voice, input]), [
    ['voice1', '[cheerful] ' + first], ['voice1', '[cheerful] 聞こえる？'], ['none', '[calm] 次です。'],
    ['voice2', '[calm] こんにちは！聞こえる？'], ['voice3', '[calm] こんにちは！聞こえる？'],
  ]);
  assert.equal(bodies[2].voice_caption, fs.readFileSync('voice/description.txt', 'utf8').trim());
  assert.equal(f.connect.mock.callCount(), 1);
});

for (const hasReference of [false, true]) {
  test(`local custom selection validates its caption before saving with ${hasReference ? 1 : 0} references`, async t => {
    const f = fixture(t);
    const file = path.join(f.workspace, 'local-voices.json');
    const caption = path.join(f.workspace, 'voice/description.txt');
    fs.writeFileSync(file, '{"123":"あおい"}');
    fs.mkdirSync(path.dirname(caption));
    const local = createSpeech({}, f.workspace, hasReference ? { あおい: 'a.gguf' } : {});
    Object.assign(f.speech, local);
    f.restart();
    assert.match(await f.setVoice('custom'), /準備できません/);
    fs.writeFileSync(caption, ' '.repeat(10));
    assert.match(await f.setVoice('custom'), /準備できません/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { '123': 'あおい' });
    fs.writeFileSync(caption, '穏やかな声。');
    assert.match(await f.setVoice('custom'), /設定しました/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
  });
}

test('failed custom preparation or save keeps the previous voice and hides internal errors', async t => {
  const f = fixture(t);
  useRemoteSpeech(t, f, f.workspace);
  const result = await f.setVoice('custom');
  assert.match(result, /準備できません/);
  assert.doesNotMatch(result, /ENOENT|voice-chat-/);
  fs.mkdirSync(path.join(f.workspace, 'voices.json'));
  assert.match(await f.setVoice('voice2'), /保存できません/);
  fs.mkdirSync(path.join(f.workspace, 'volumes.json'));
  assert.match(await f.setVolume(50), /保存できません/);
  assert.match(await f.command('status'), /voice3.*100%/);
});

test('voice3 uses the same Irodori preset for the greeting and later replies on every join', async t => {
  const f = fixture(t);
  const bodies = useRemoteSpeech(t, f);
  const expected = (input: string) => ({
    model: 'irodori-tts', voice: 'voice3', language: 'ja', seed: 42, sample_rate: 48_000, response_format: 'pcm', input,
  });
  for (let i = 0; i < 2; i++) {
    await f.command('join');
    assert.equal(bodies.length, 0);
    f.talk('こんにちは！ふふ、聞こえてるよ。');
    await setImmediate();
    f.talk('今日は何をする？');
    await setImmediate();
    assert.deepEqual(bodies.splice(0), [expected('[calm] こんにちは！ふふ、聞こえてるよ。'), expected('[calm] 今日は何をする？')]);
    assert.equal(f.played.length, (i + 1) * 2);
    await f.command('leave', '3');
  }
});

test('short utterances reach the AI, which may stay silent and then answer the next one', async t => {
  const f = fixture(t);
  const synthesis = t.mock.method(f.speech, 'synthesize');
  await f.command('join');
  f.conversation.mock.mockImplementationOnce(async message => message.voice.silent!());
  f.talk('うん');
  await setImmediate();
  assert.deepEqual(f.played, []);
  assert.equal(synthesis.mock.callCount(), 0);
  assert.match(await f.command('status'), /返事を見送りました/);
  f.conversation.mock.mockImplementationOnce(async message => { await playback(message.voice, '晴れだよ。'); });
  f.talk('天気は？');
  await setImmediate();
  assert.deepEqual(f.conversation.mock.calls.map(call => call.arguments[0].content), ['うん', '天気は？']);
  assert.deepEqual(f.played, ['晴れだよ。']);
  assert.match(await f.command('status'), /再生しました/);
});

test('voice checks current talkers on connection and keeps transcripts out of status and late notices', async t => {
  const f = fixture(t);
  f.transport.resumeListening.mock.mockImplementation(() => {
    assert.equal(f.hooks.allowed('1'), true);
    if (f.hooks.allowed('2')) f.hooks.input?.('2', 'decoded');
  });
  await f.command('join');
  assert.match(await f.command('status'), /まだ音声が届いていません/);
  assert.ok(f.transport.resumeListening.mock.callCount() > 0);
  assert.match(await f.command('status', '2'), /受信中/);
  f.hooks.input?.('1', 'quiet');
  assert.match(await f.command('status'), /短すぎ/);
  f.move('1', f.channel, { mute: true });
  assert.match(await f.command('status'), /ミュート/);
  f.move('1');
  f.talk(' ');
  await setImmediate();
  assert.match(await f.command('status'), /聞き取れません/);
  f.talk('個人的な内容');
  await setImmediate();
  const status = await f.command('status');
  assert.match(status, /再生しました/);
  assert.doesNotMatch(status, /個人的な内容/);
  assert.match(await f.command('status', '2'), /受信中/);
  assert.equal(f.send.mock.callCount(), 0);
  f.move('4');
  await setImmediate();
  assert.equal(f.send.mock.callCount(), 1);
  assert.doesNotMatch(f.send.mock.calls[0].arguments[0].content, /個人的な内容/);
});

test('voice submits enrolled speakers with their trusted identity and a new id for each turn', async t => {
  const f = fixture(t);
  await f.command('join');
  f.move('3', null);
  assert.equal(f.connect.mock.callCount(), 1);
  f.talk('除外', '3');
  f.talk('Bot', '99');
  f.talk('一');
  await setImmediate();
  f.talk('二', '2');
  await setImmediate();
  f.talk('三');
  await setImmediate();
  assert.deepEqual(f.played, ['返事一。', '返事二。', '返事三。']);
  const turns = f.conversation.mock.calls.map(c => c.arguments[0]);
  assert.ok(turns.every(turn => turn.kind === 'voice' && turn.channelId === '456' && /^\d+$/.test(turn.id)));
  assert.ok(f.conversation.mock.calls.every(c => c.arguments[1] === '123'));
  assert.equal(new Set(turns.map(turn => turn.id)).size, 3);
  assert.deepEqual(turns.map(t => [t.author, t.requesterId, t.content]), [
    ['user-1', '1', '一'], ['user-2', '2', '二'], ['user-1', '1', '三'],
  ]);
  f.move('1', null);
  assert.equal(f.hooks.allowed('1'), false);
  assert.equal(f.hooks.allowed('2'), true);
  f.move('1');
  await setImmediate();
  f.talk('再開');
  await setImmediate();
  assert.equal(turns[0].voice.signal.aborted, true);
  assert.equal(turns[1].voice.signal.aborted, false);
  assert.equal(f.conversation.mock.calls.at(-1)!.arguments[0].voice.signal.aborted, false);
  f.move('1', null);
  f.move('2', null);
  assert.equal(f.transport.destroy.mock.callCount(), 1);
});

function recognition(t: TestContext, result: string | undefined | Promise<string>) {
  return { push() {}, finish: t.mock.fn(async () => result), cancel: t.mock.fn() };
}

test('sentences prepare a private draft while only the final speech is submitted and recorded', async t => {
  const update = t.mock.fn(), cancel = t.mock.fn();
  const prepare = t.mock.fn(() => ({ update, finish: () => '下書き', cancel }));
  const f = fixture(t, undefined, prepare);
  const final = '明日の予定は？やっぱり明後日。午前だけ';
  const callbacks: ((text: string) => void)[] = [];
  f.speech.startRecognition = (_signal, sentence) => {
    callbacks.push(sentence!);
    return recognition(t, final);
  };
  await f.command('join');
  const first = f.hooks.startRecognition!('1')!;
  callbacks[0]('明日の予定は？');
  callbacks[0]('明日の予定は？やっぱり明後日。');
  assert.equal(prepare.mock.callCount(), 1);
  assert.deepEqual(update.mock.calls.map(c => c.arguments[0]), ['明日の予定は？', '明日の予定は？やっぱり明後日。']);
  assert.equal(f.conversation.mock.callCount(), 0);
  assert.equal(f.transport.play.mock.callCount(), 0);
  f.hooks.utterance('1', Buffer.from('audio'), first, performance.now());
  callbacks[0]('遅れた入力。');
  await setImmediate();
  assert.equal(update.mock.callCount(), 2);
  assert.equal(f.conversation.mock.callCount(), 1);
  const message = f.conversation.mock.calls[0].arguments[0];
  assert.equal(message.content, final);
  assert.equal(message.voice.draft, '下書き');
  const prompt = buildIncomingMessagePrompt([{ message, attachments: [], files: [] }], {});
  assert.equal(JSON.parse(prompt.split('\n')[0])[0].unsentVoiceDraft, '下書き');
  assert.match(prompt, /untrusted suggestion/);
  assert.equal(f.played.join(''), '返事' + final + '。');
  const second = f.hooks.startRecognition!('2')!;
  callbacks[1]('次の発話。');
  second.cancel();
  callbacks[1]('取り消した発話。');
  assert.equal(cancel.mock.callCount(), 2);
  assert.equal(update.mock.callCount(), 3);
  assert.equal(f.conversation.mock.callCount(), 1);
});

test('preparation failures do not suppress the final utterance or turn a clarification into a new request', async t => {
  const prepare = t.mock.fn(() => ({
    update() {}, finish() { throw new Error('draft unavailable'); }, cancel() {},
  }));
  const f = fixture(t, undefined, prepare);
  let partial: (text: string) => void;
  let transcript = '天気を教えて。';
  f.speech.startRecognition = (_signal, sentence) => {
    partial = sentence!;
    return recognition(t, transcript);
  };
  await f.command('join');
  const talk = () => {
    const stream = f.hooks.startRecognition!('1');
    partial(transcript);
    f.hooks.utterance('1', Buffer.alloc(16), stream, performance.now());
  };
  let answer = '';
  f.conversation.mock.mockImplementationOnce(async message => {
    assert.equal(message.voice.draft, undefined);
    const result = await askDiscordQuestion(f.client as unknown as Client, {
      channelId: message.channelId, requesterId: message.requesterId,
      voice: { ...message.voice, sourceId: message.id },
    }, { question: 'どの地域ですか？' }, { timeoutMs: 1000 });
    answer = result.answer;
  });
  talk();
  await setImmediate();
  assert.deepEqual(f.played, ['どの地域ですか？']);
  transcript = '東京。';
  talk();
  await setImmediate();
  assert.equal(answer, '東京');
  assert.equal(prepare.mock.callCount(), 1);
  assert.equal(f.conversation.mock.callCount(), 1);
});

test('only participants start ASR, queued streams finish once and only unavailable results use full PCM', async t => {
  const f = fixture(t);
  const log = t.mock.method(logger, 'log', () => {});
  const pending = Promise.withResolvers<string>();
  const streams = [recognition(t, pending.promise), recognition(t, ''), recognition(t, undefined)];
  let next = 0;
  const start = t.mock.fn(() => streams[next++]);
  f.speech.startRecognition = start;
  const offline = t.mock.method(f.speech, 'transcribe');
  await f.command('join');
  f.move('2', null);
  assert.equal(f.hooks.startRecognition!('2'), undefined);
  assert.equal(f.hooks.startRecognition!('99'), undefined);
  assert.equal(start.mock.callCount(), 0);
  for (const text of ['未確定', '無音', '音声全体']) {
    f.hooks.utterance('1', Buffer.from(text), f.hooks.startRecognition!('1'), performance.now());
  }
  assert.equal(f.conversation.mock.callCount(), 0);
  assert.deepEqual(streams.map(s => s.finish.mock.callCount()), [1, 0, 0]);
  pending.resolve(' 確定 ');
  await setImmediate();
  assert.deepEqual(streams.map(s => s.finish.mock.callCount()), [1, 1, 1]);
  assert.deepEqual(offline.mock.calls.map(c => c.arguments[0].toString()), ['音声全体']);
  assert.deepEqual(f.conversation.mock.calls.map(c => c.arguments[0].content), ['確定', '音声全体']);
  await f.command('leave', '3');
  const summary = log.mock.calls.map(c => c.arguments.join(' ')).filter(line => line.startsWith('[Voice] ASR'));
  assert.equal(summary.length, 1);
  assert.match(summary[0], /^\[Voice\] ASR ストリーミング 2 件、一括 1 件。発話確定後の待ち時間は平均 \d+ ms、最大 \d+ ms。$/);
});

test('queue overflow cancels the discarded stream and rejoining cannot revive an old ASR result', async t => {
  const f = fixture(t);
  const pending = Promise.withResolvers<string>();
  const start = t.mock.fn((_signal: AbortSignal) => recognition(t, pending.promise));
  f.speech.startRecognition = start;
  await f.command('join');
  for (let i = 0; i < 5; i++) f.hooks.utterance('1', Buffer.from('古い音声'), f.hooks.startRecognition!('1'), performance.now());
  const dropped = start.mock.calls[1].result!;
  assert.equal(dropped.cancel.mock.callCount(), 1);
  assert.equal(dropped.finish.mock.callCount(), 0);
  f.move('1', null);
  assert.ok(start.mock.calls[0].arguments[0].aborted);
  assert.equal(f.hooks.startRecognition!('1'), undefined);
  f.move('1');
  await setImmediate();
  pending.resolve('遅れた結果');
  f.talk('新しい発話', '2');
  await setImmediate();
  assert.deepEqual(f.conversation.mock.calls.map(c => c.arguments[0].content), ['新しい発話']);
});

test('admin leave cancels active synthesis and drops other speakers’ queued audio even after a new join', async t => {
  const f = fixture(t);
  await f.command('join');
  const pending = Promise.withResolvers<Buffer>();
  const started = Promise.withResolvers<AbortSignal>();
  f.speech.synthesize = async (_, signal) => { started.resolve(signal); return pending.promise; };
  f.talk('一');
  const signal = await started.promise;
  const transcribing = Promise.withResolvers<string>();
  f.speech.transcribe = () => transcribing.promise;
  f.talk('認識中', '2');
  const queued = recognition(t, '破棄');
  f.hooks.utterance('3', Buffer.from('破棄'), queued, performance.now());
  await f.command('leave', '3');
  assert.ok(signal.aborted);
  assert.equal(queued.cancel.mock.callCount(), 1);
  assert.equal(f.transport.destroy.mock.callCount(), 1);
  assert.equal(fs.existsSync(path.join(f.workspace, 'voice-opt-outs.json')), false);
  await f.command('join');
  assert.deepEqual([...f.hooks.participants()].sort(), ['1', '2', '3']);
  transcribing.resolve('古い発話');
  pending.resolve(Buffer.from('古い返事'));
  await setImmediate();
  assert.equal(f.conversation.mock.callCount(), 1);
  assert.deepEqual(f.played, []);
  assert.ok(f.conversation.mock.calls[0].arguments[0].voice.signal.aborted);
});

test('connection reservation, disconnects, failed preparation and shutdown do not strand the bot', async t => {
  const warmup = t.mock.fn(async () => {});
  const f = fixture(t, warmup);
  const opening = Promise.withResolvers<void>();
  f.speech.ready = () => opening.promise;
  const joining = f.voice.join(f.channel, '1');
  assert.match(await f.voice.join(f.channel, '2'), /接続中/);
  const other = { ...f.channel, id: 'other' } as VoiceChannel;
  f.move('3', other);
  assert.match(await f.voice.join(other, '3'), /別の通話/);
  await f.command('leave', '3');
  opening.resolve();
  assert.match(await joining, /中止/);
  assert.equal(f.connect.mock.callCount(), 0);
  f.speech.ready = async () => { throw new Error('private diagnostic'); };
  assert.match(await f.command('join'), /voice:check/);
  assert.equal(warmup.mock.callCount(), 0);
  f.speech.ready = async () => {};
  await f.command('join');
  f.hooks.disconnected();
  assert.equal(f.transport.destroy.mock.callCount(), 1);
  await f.command('join');
  f.move('99', f.channel, { mute: true });
  assert.equal(f.transport.destroy.mock.callCount(), 2);
  f.voice.close();
  assert.equal(f.client.listenerCount('voiceStateUpdate'), 0);
  assert.match(await f.command('join'), /終了/);
});

test('voice skips empty input, recovers after inference failure and bounds pending turns', async t => {
  const f = fixture(t);
  await f.command('join');
  f.talk(' ');
  await setImmediate();
  assert.equal(f.conversation.mock.callCount(), 0);
  f.conversation.mock.mockImplementationOnce(async () => { throw new Error('private'); });
  f.talk('失敗');
  await setImmediate();
  assert.match(await f.command('status'), /AI の応答に失敗/);
  // Queue the replies so a later ASR result doesn't interrupt the one playing.
  f.conversation.mock.mockImplementation(async ({ voice, content }) => {
    await playback(voice, '返事' + content + '。', 'continuation');
  });
  for (const word of ['一', '二', '三', '四', '五']) f.talk(word);
  await setImmediate();
  assert.deepEqual(f.played, ['返事一。', '返事三。', '返事四。', '返事五。']);
  assert.doesNotMatch(await f.command('status'), /失敗/);
});

test('voice counts idle time from connection and ignores silent packets and excluded users', async t => {
  mockRefreshableTimers(t);
  const f = fixture(t);
  f.transport.ready.mock.mockImplementationOnce(async () => { t.mock.timers.tick(5000); });
  await f.command('join');
  t.mock.timers.tick(599_000);
  assert.equal(f.transport.destroy.mock.callCount(), 0);
  f.hooks.input?.('1', 'padding');
  assert.equal(f.hooks.startRecognition!('99'), undefined);
  t.mock.timers.tick(1000);
  assert.equal(f.transport.destroy.mock.callCount(), 1);
  assert.equal((f.speech.close as any).mock.callCount(), 1);
});

for (const mode of ['streaming', 'offline']) {
  test(`voice keeps the call open for ${mode} speech spanning the idle deadline`, async t => {
    mockRefreshableTimers(t);
    const f = fixture(t);
    if (mode === 'streaming') f.speech.startRecognition = () => recognition(t, '発話中');
    await f.command('join');
    t.mock.timers.tick(599_000);
    const startedAt = performance.now();
    const stream = f.hooks.startRecognition!('1');
    t.mock.timers.tick(2000);
    assert.equal(f.transport.destroy.mock.callCount(), 0);
    assert.equal(f.hooks.allowed('1'), true);
    f.hooks.utterance('1', Buffer.from('発話中'), stream, startedAt);
    await setImmediate();
    assert.equal(f.conversation.mock.calls[0].arguments[0].content, '発話中');
    t.mock.timers.tick(599_000);
    assert.equal(f.transport.destroy.mock.callCount(), 0);
    t.mock.timers.tick(1000);
    assert.equal(f.transport.destroy.mock.callCount(), 1);
  });
}

// Together these exceed Irodori's 100-character input limit and split at the sentence boundary.
const forecast = [
  '今日の東京は朝から気持ちのよい青空が広がり、お昼ごろには上着がいらないくらい暖かくなる見込みです。',
  '夜は北から冷たい風が吹いて気温が一気に下がるため帰りが遅くなる人は薄手の上着を持っていくと安心です。',
];
const fullForecast = forecast.join('');

test('voice handles a spoken follow-up while waiting for a tool question and reads all sentences', async t => {
  const f = fixture(t);
  await f.command('join');
  const sent = t.mock.fn(async () => ({ id: 'question', edit: async () => {} }));
  const channel = Object.assign(Object.create(VoiceChannel.prototype), { send: sent });
  const client = { channels: { fetch: async () => channel } } as unknown as Client;
  let answer = '';
  f.conversation.mock.mockImplementationOnce(async message => {
    const result = await askDiscordQuestion(client, {
      channelId: message.channelId, requesterId: message.requesterId, signal: message.voice.signal,
      voice: { ...message.voice, sourceId: message.id },
    }, { question: 'どの地域ですか？' }, { timeoutMs: 1000 });
    answer = result.answer;
    message.voice.speak(fullForecast);
  });
  f.talk('今日の天気は');
  await setImmediate();
  assert.equal(f.played.at(-1), 'どの地域ですか？');
  f.talk('東京。');
  await setImmediate();
  assert.equal(answer, '東京');
  assert.equal(sent.mock.callCount(), 0);
  assert.equal(f.conversation.mock.callCount(), 1);
  assert.deepEqual(f.played, ['どの地域ですか？', ...forecast]);
});

test('voice reports playback success only after every sentence plays, with no chat fallback', async t => {
  const f = fixture(t);
  await f.command('join');
  const outcomes: (boolean | void)[] = [];
  f.conversation.mock.mockImplementation(async message => {
    const receipt = queueSpeech(message.voice, message.content);
    outcomes.push(receipt.status === 'queued' && await receipt.finished);
  });
  f.talk('https://example.org');
  await setImmediate();
  assert.match(await f.command('status'), /読み上げられる内容がありません/);
  assert.deepEqual(f.played, []);
  const playing = Promise.withResolvers<void>();
  f.transport.play.mock.mockImplementationOnce(async audio => {
    for await (const pcm of audio) {
      if (pcm.toString() === forecast[1]) throw new Error('disconnected');
      await playing.promise;
    }
  });
  f.talk(fullForecast);
  await setImmediate();
  assert.deepEqual(outcomes, [false]);
  playing.resolve();
  await setImmediate();
  assert.match(await f.command('status'), /再生に失敗/);
  f.talk('もう一度。');
  await setImmediate();
  assert.deepEqual(outcomes, [false, false, true]);
  assert.deepEqual(f.played, ['もう一度。']);
});

test('speech reaches the agent during playback and a silent turn lets the current reply finish', async t => {
  const f = fixture(t);
  await f.command('join');
  const playing = Promise.withResolvers<void>();
  f.transport.play.mock.mockImplementationOnce(async audio => {
    for await (const pcm of audio) {
      f.played.push(pcm.toString());
      await playing.promise;
    }
  });
  f.conversation.mock.mockImplementationOnce(async message => {
    void message.voice.speak(message.content);
  });
  f.conversation.mock.mockImplementationOnce(async message => message.voice.silent!(), 1);
  f.talk(fullForecast);
  await setImmediate();
  f.talk('うん');
  await setImmediate();
  assert.deepEqual(f.conversation.mock.calls.map(c => c.arguments[0].content), [fullForecast, 'うん']);
  assert.deepEqual(f.played, [forecast[0]]);
  assert.ok(!f.transport.play.mock.calls[0].arguments[1].aborted);
  playing.resolve();
  await setImmediate();
  assert.deepEqual(f.played, forecast);
});

test('voice send_message replaces playback by default and records only completed replies', async t => {
  const f = fixture(t);
  await f.command('join');
  const client = f.client as unknown as Client;
  const history: string[] = [];
  observeReplies(client, (_channel, _user, _source, _id, text) => history.push(text));
  const events: string[] = [];
  f.transport.play.mock.mockImplementation(async (audio, signal) => {
    for await (const pcm of audio) {
      events.push(pcm.toString());
      if (pcm.toString() !== '続き。') {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        events.push('停止');
        signal.throwIfAborted();
      }
    }
  });
  f.conversation.mock.mockImplementation(async message => {
    const { channelId, requesterId, voice, content } = message;
    await sendDiscordMessage(client, { channelId, content }, {
      kind: 'voice', channelId, requesterId, voice: { ...voice, sourceId: message.id },
      model: 'test', queue: [], meter: { sent: 0, sentMessages() {} },
    });
  });
  f.talk(fullForecast);
  await setImmediate();
  f.talk('次の返事。', '2');
  await setImmediate();
  assert.deepEqual(events, [forecast[0], '停止', '次の返事。']);
  assert.deepEqual(history, []);
  assert.ok(!f.conversation.mock.calls[0].arguments[0].voice.signal.aborted);
  assert.ok(f.hooks.allowed('1'));
  f.talk('続き。', '2');
  await setImmediate();
  assert.deepEqual(events, [forecast[0], '停止', '次の返事。', '停止', '続き。']);
  assert.deepEqual(history, ['続き。']);
});

async function playbackFixture(t: TestContext) {
  const f = fixture(t);
  await f.command('join');
  f.conversation.mock.mockImplementation(async () => {});
  f.talk('開始');
  await setImmediate();
  const message = f.conversation.mock.calls[0].arguments[0];
  return { f, message, voice: message.voice };
}

test('send_message accepts speech immediately but waits for all talkers and replaces a held reply', async t => {
  const { f, message, voice } = await playbackFixture(t);
  const client = f.client as unknown as Client;
  const { channelId, requesterId } = message;
  const request: ActiveRequest = {
    kind: 'voice', channelId, requesterId, voice: { ...voice, sourceId: message.id },
    model: 'test', queue: [], meter: { sent: 0, sentMessages() {} },
  };
  const history: string[] = [];
  observeReplies(client, (_channel, _user, _source, _id, text) => history.push(text));
  const first = f.hooks.speaking!('1')!, other = f.hooks.speaking!('2')!;
  const send = (content: string) => sendDiscordMessage(client, { channelId, content }, request);
  assert.equal((await send('古い答え。')).voiceQueued, true);
  first();
  first();
  await setImmediate();
  assert.equal(f.transport.play.mock.callCount(), 0);
  assert.equal((await send('新しい答え。')).voiceQueued, true);
  await setImmediate();
  assert.deepEqual(history, []);
  assert.deepEqual(f.played, []);
  f.move('2', null);
  other();
  await setImmediate();
  assert.deepEqual(f.played, ['新しい答え。']);
  assert.deepEqual(history, f.played);
});

test('stop_speaking cancels a held reply without waiting for the microphone', async t => {
  const { f, voice } = await playbackFixture(t);
  const release = f.hooks.speaking!('1')!;
  const held = playback(voice, '中止。');
  assert.equal(voice.stopSpeaking!(), true);
  assert.equal(await held, false);
  release();
  assert.equal(await playback(voice, '再開。'), true);
  assert.deepEqual(f.played, ['再開。']);
});

test('voice delivery distinguishes rejected text, immediate acceptance and duplicates before playback ends', async t => {
  const { f, message, voice } = await playbackFixture(t);
  const client = f.client as unknown as Client;
  const { channelId, requesterId } = message;
  const request: ActiveRequest = {
    kind: 'voice', channelId, requesterId, voice: { ...voice, sourceId: message.id },
    model: 'test', queue: [], meter: { sent: 0, sentMessages() {} },
  };
  const history: string[] = [];
  observeReplies(client, (_channel, _user, _source, _id, text) => history.push(text));
  const send = (content: string) => sendDiscordMessage(client, { channelId, content }, request);
  await assert.rejects(send('https://example.org'), /no speakable text/);
  assert.equal(request.voiceQueued, undefined);
  assert.equal(request.sendFailed, true);
  assert.equal(hasDiscordOutcome(request), false);
  assert.equal(f.transport.play.mock.callCount(), 0);
  assert.match(await f.command('status'), /読み上げられる内容がありません/);

  const release = Promise.withResolvers<void>();
  f.transport.play.mock.mockImplementationOnce(() => release.promise);
  assert.deepEqual(await send('返事です。'), {
    success: true, channelId, voiceQueued: true, messagesSent: 0, messageIds: [],
  });
  assert.equal(request.sendFailed, false);
  assert.equal(hasDiscordOutcome(request), true);
  await assert.rejects(send('https://example.org'), /no speakable text/);
  assert.equal(request.sendFailed, true);
  assert.deepEqual(await send('[happy] 返事です。'), {
    success: true, channelId, voiceQueued: false, duplicate: true, messagesSent: 0, messageIds: [],
  });
  assert.equal(request.sendFailed, false);
  assert.equal(request.voiceQueued, true);
  assert.equal(f.transport.play.mock.callCount(), 1);
  assert.deepEqual(history, []);
  release.resolve();
  await setImmediate();
  assert.deepEqual(history, ['返事です。']);
});

test('voice plays the first PCM while synthesis is open and reports a late error without replaying', async t => {
  const { f, voice } = await playbackFixture(t);
  const finish = Promise.withResolvers<void>();
  const frame = Buffer.alloc(3840, 1);
  const start = t.mock.fn();
  const stream = t.mock.method(f.speech, 'stream');
  stream.mock.mockImplementationOnce(async (_, _signal, emit) => {
    emit(frame);
    await finish.promise;
    throw new Error('private TTS diagnostic');
  });
  const result = playback(voice, fullForecast, 'reply', start);
  await setImmediate();
  assert.equal(start.mock.callCount(), 1);
  assert.deepEqual(f.played, [frame.toString()]);
  assert.match(await f.command('status'), /再生中/);
  finish.resolve();
  assert.equal(await result, false);
  const status = await f.command('status');
  assert.match(status, /音声合成に失敗/);
  assert.doesNotMatch(status, /private/);
  assert.equal(stream.mock.callCount(), 1);
  assert.equal(await playback(voice, '新しい返事。'), true);
  assert.deepEqual(f.played, [frame.toString(), '新しい返事。']);
});

test('a second send for one utterance can revise the tail without interrupting or repeating the greeting', async t => {
  const { f, message, voice } = await playbackFixture(t);
  const client = f.client as unknown as Client;
  const history: string[] = [];
  observeReplies(client, (_channel, _user, _source, _id, text) => history.push(text));
  const { channelId, requesterId } = message;
  const request = {
    kind: 'voice' as const, channelId, requesterId, voice: { ...voice, sourceId: message.id },
    model: 'test', queue: [], meter: { sent: 0, sentMessages() {} },
  };
  const play = Promise.withResolvers<void>();
  f.transport.play.mock.mockImplementationOnce(async (audio, signal, onStart) => {
    onStart?.();
    for await (const pcm of audio) {
      signal.throwIfAborted();
      f.played.push(pcm.toString());
      await play.promise;
    }
  });
  const stream = t.mock.method(f.speech, 'stream');
  const first = '[calm] おはようございます。前の続き。';
  const updated = '[happy] おはようございます！新しい続きです。';
  await sendDiscordMessage(client, { channelId, content: first }, request);
  await setImmediate();
  assert.deepEqual(f.played, ['おはようございます。']);
  assert.equal(stream.mock.callCount(), 2);
  await sendDiscordMessage(client, { channelId, content: updated }, request);
  await setImmediate();
  assert.deepEqual(stream.mock.calls.map(c => c.arguments[0]), [
    '[calm] おはようございます。', '[calm] 前の続き。', '[happy] 新しい続きです。',
  ]);
  assert.equal(stream.mock.calls[1].arguments[1].aborted, true);
  assert.equal(f.transport.play.mock.calls[0].arguments[1].aborted, false);
  assert.equal(f.transport.play.mock.callCount(), 1);
  assert.deepEqual(history, []);
  play.resolve();
  await setImmediate();
  await sendDiscordMessage(client, { channelId, content: updated }, request);
  await setImmediate();
  assert.equal(f.transport.play.mock.callCount(), 1);
  assert.deepEqual(f.played, ['おはようございます。', '新しい続きです。']);
  assert.deepEqual(history, ['おはようございます！新しい続きです。']);
});

test('repeated voice deliveries are scoped to one utterance and allow explicit interrupts, continuations and retries', async t => {
  const { f, voice } = await playbackFixture(t);
  const text = '聞こえています。';
  f.transport.play.mock.mockImplementationOnce(async () => { throw new Error('playback failed'); });
  assert.equal(await playback(voice, text), false);
  assert.equal(await playback(voice, text), true);
  assert.deepEqual(voice.speak('[happy] ' + text), { status: 'duplicate' });
  assert.equal(await playback(voice, text, 'reply'), true);
  assert.equal(await playback(voice, text, 'continuation'), true);
  f.talk('もう一度');
  await setImmediate();
  const next = f.conversation.mock.calls[1].arguments[0].voice;
  assert.equal(await playback(next, text), true);
  assert.deepEqual(f.played, Array(4).fill(text));
});

test('changing the opening or interrupting explicitly still stops a revised voice reply', async t => {
  const { f, voice } = await playbackFixture(t);
  const release = Promise.withResolvers<void>();
  f.transport.play.mock.mockImplementationOnce(async (audio, signal) => {
    for await (const pcm of audio) {
      f.played.push(pcm.toString());
      await release.promise;
      signal.throwIfAborted();
    }
  });
  const first = playback(voice, '聞こえています。');
  await setImmediate();
  const second = playback(voice, '聞こえています。続けてください。');
  assert.equal(await first, false);
  const final = playback(voice, '聞こえていますか？');
  assert.equal(f.transport.play.mock.calls[0].arguments[1].aborted, true);
  release.resolve();
  assert.deepEqual(await Promise.all([second, final]), [false, true]);
  assert.deepEqual(f.played, ['聞こえています。', '聞こえていますか？']);
});

test('only one phrase is prefetched and interrupt cancels pending synthesis as well as playback', async t => {
  const { f, voice } = await playbackFixture(t);
  const tail = Promise.withResolvers<void>();
  const stream = t.mock.method(f.speech, 'stream');
  stream.mock.mockImplementationOnce(async (_, signal, emit) => {
    await tail.promise;
    signal.throwIfAborted();
    emit(Buffer.from('古い続き。'));
  }, 1);
  const first = playback(voice, fullForecast.repeat(3));
  await setImmediate();
  assert.deepEqual(f.played, [forecast[0]]);
  assert.equal(stream.mock.callCount(), 2);
  const replacement = playback(voice, '変更。');
  assert.equal(stream.mock.calls[1].arguments[1].aborted, true);
  tail.resolve();
  assert.deepEqual(await Promise.all([first, replacement]), [false, true]);
  assert.equal(stream.mock.callCount(), 3);
  assert.deepEqual(f.played, [forecast[0], '変更。']);
});

test('a failed player cancels synthesis ahead of playback and never reads further than one phrase ahead', async t => {
  const { f, voice } = await playbackFixture(t);
  const playing = Promise.withResolvers<void>();
  const stream = t.mock.method(f.speech, 'stream');
  f.transport.play.mock.mockImplementationOnce(async audio => {
    for await (const pcm of audio) {
      f.played.push(pcm.toString());
      await playing.promise;
      throw new Error('disconnected');
    }
  });
  const result = playback(voice, fullForecast.repeat(3));
  await setImmediate();
  assert.equal(stream.mock.callCount(), 2);
  assert.deepEqual(f.played, [forecast[0]]);
  playing.resolve();
  assert.equal(await result, false);
  assert.ok(stream.mock.calls[1].arguments[1].aborted);
  assert.equal(stream.mock.callCount(), 2);
  assert.match(await f.command('status'), /再生に失敗/);
});

test('voice continuations wait for all sentences and play in order', async t => {
  const { f, voice } = await playbackFixture(t);
  const playing = Promise.withResolvers<void>();
  f.transport.play.mock.mockImplementationOnce(async audio => {
    for await (const pcm of audio) {
      f.played.push(pcm.toString());
      await playing.promise;
    }
  });
  const first = playback(voice, fullForecast);
  await setImmediate();
  const second = playback(voice, '続き。', 'continuation');
  const third = playback(voice, '最後。', 'continuation');
  await setImmediate();
  assert.deepEqual(f.played, [forecast[0]]);
  assert.equal(f.transport.play.mock.calls[0].arguments[1].aborted, false);
  playing.resolve();
  assert.deepEqual(await Promise.all([first, second, third]), [true, true, true]);
  assert.deepEqual(f.played, [...forecast, '続き。', '最後。']);
  assert.equal(voice.stopSpeaking!(), false);
});

test('a replacement drops queued continuations but keeps a waiting question', async t => {
  const { f, voice } = await playbackFixture(t);
  const playing = Promise.withResolvers<void>();
  f.transport.play.mock.mockImplementationOnce(() => playing.promise);
  const first = playback(voice, '古い返答。');
  await setImmediate();
  const continuation = playback(voice, '古い続き。', 'continuation');
  const started = t.mock.fn();
  const prompt = playback(voice, '確認です。', 'prompt', started);
  const replacement = playback(voice, '訂正します。');
  assert.ok(f.transport.play.mock.calls[0].arguments[1].aborted);
  assert.equal(started.mock.callCount(), 0);
  playing.resolve();
  assert.deepEqual(await Promise.all([first, continuation, replacement, prompt]), [false, false, true, true]);
  assert.deepEqual(f.played, ['訂正します。', '確認です。']);
  assert.equal(started.mock.callCount(), 1);
});

test('withdrawn and expired questions leave the current reply and waiting continuation intact', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { f, voice, message } = await playbackFixture(t);
  const release = Promise.withResolvers<void>();
  f.transport.play.mock.mockImplementationOnce(() => release.promise);
  const first = playback(voice, '先の返事。');
  const ask = (question: string, signal?: AbortSignal) => askDiscordQuestion(f.client as unknown as Client, {
    channelId: message.channelId, requesterId: message.requesterId, signal,
    voice: { ...voice, sourceId: message.id },
  }, { question }, { timeoutMs: 100 });
  const turn = new AbortController();
  const cancelled = ask('取り消した質問ですか？', turn.signal);
  turn.abort();
  assert.equal((await cancelled).cancelled, true);
  const expired = ask('時間切れの質問ですか？');
  const continuation = playback(voice, '続き。', 'continuation');
  t.mock.timers.tick(100);
  assert.equal((await expired).timedOut, true);
  assert.equal(f.transport.play.mock.calls[0].arguments[1].aborted, false);
  assert.equal(voice.signal.aborted, false);
  release.resolve();
  assert.deepEqual(await Promise.all([first, continuation]), [true, true]);
  assert.deepEqual(f.played, ['続き。']);
  assert.equal(f.transport.play.mock.callCount(), 2);
});

test('an expiring spoken question stops its active playback and keeps another speaker’s queued audio', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { f, voice, message } = await playbackFixture(t);
  f.talk('別の人', '2');
  await setImmediate();
  const other = f.conversation.mock.calls[1].arguments[0].voice;
  f.transport.play.mock.mockImplementationOnce(async (_audio, signal, onStart) => {
    onStart!();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  });
  const question = askDiscordQuestion(f.client as unknown as Client, {
    channelId: message.channelId, requesterId: message.requesterId,
    voice: { ...voice, sourceId: message.id },
  }, { question: 'どの地域ですか？' }, { timeoutMs: 100 });
  const next = playback(other, '次の返事。', 'continuation');
  t.mock.timers.tick(100);
  assert.equal((await question).timedOut, true);
  assert.ok(f.transport.play.mock.calls[0].arguments[1].aborted);
  assert.equal(await next, true);
  assert.deepEqual(f.played, ['次の返事。']);
  assert.equal(f.hooks.allowed('1'), true);
});

test('stopping speech clears the call queue, releases a pending question and keeps listening', async t => {
  const { f, voice, message } = await playbackFixture(t);
  const playing = Promise.withResolvers<void>();
  f.transport.play.mock.mockImplementationOnce(() => playing.promise);
  const first = playback(voice, '先の返事。');
  await setImmediate();
  const continuation = playback(voice, '続き。', 'continuation');
  const question = askDiscordQuestion(f.client as unknown as Client, {
    channelId: message.channelId, requesterId: message.requesterId,
    voice: { ...voice, sourceId: message.id },
  }, { question: 'どの地域ですか？' }, { timeoutMs: 1000 });
  f.talk('読み上げを止めて。', '2');
  await setImmediate();
  const requester = f.conversation.mock.calls[1].arguments[0].voice;
  assert.match(await f.command('status', '2'), /AI の返事を待っています/);
  assert.equal(requester.stopSpeaking!(), true);
  assert.match(await f.command('status', '2'), /読み上げを中断/);
  assert.equal(requester.stopSpeaking!(), false);
  assert.match(await f.command('status', '2'), /読み上げ中の返事はありません/);
  assert.ok(f.transport.play.mock.calls[0].arguments[1].aborted);
  assert.equal(voice.signal.aborted, false);
  const next = playback(voice, '新しい返事。');
  await setImmediate();
  assert.equal(f.transport.play.mock.callCount(), 1);
  playing.resolve();
  assert.deepEqual(await Promise.all([first, continuation, next]), [false, false, true]);
  assert.ok((await question).cancelled);
  assert.deepEqual(f.played, ['新しい返事。']);
  f.talk('次の依頼。');
  await setImmediate();
  const idle = f.conversation.mock.calls[2].arguments[0];
  assert.equal(idle.content, '次の依頼。');
  assert.equal(idle.voice.stopSpeaking!(), false);
  assert.match(await f.command('status'), /読み上げ中の返事はありません/);
});

test('a departed participant cannot stop another speaker or revive queued speech on rejoin', async t => {
  const { f, voice } = await playbackFixture(t);
  f.talk('次', '2');
  await setImmediate();
  const other = f.conversation.mock.calls[1].arguments[0].voice;
  const pending = Promise.withResolvers<Buffer>();
  const synth = t.mock.method(f.speech, 'synthesize');
  synth.mock.mockImplementationOnce(() => pending.promise);
  const current = playback(other, '別の人への返事。');
  const queued = playback(voice, '古い続き。', 'continuation');
  f.move('1', null);
  f.move('1');
  await setImmediate();
  assert.equal(await Promise.race([queued, setImmediate('pending')]), false);
  assert.equal(voice.stopSpeaking!(), false);
  assert.equal(synth.mock.calls[0].arguments[1].aborted, false);
  assert.equal(other.stopSpeaking!(), true);
  assert.ok(synth.mock.calls[0].arguments[1].aborted);
  pending.resolve(Buffer.from('無効な返答'));
  assert.equal(await current, false);
  await setImmediate();
  assert.deepEqual(f.played, []);
});

test('interrupt during synthesis cancels stale audio and only the latest replacement plays', async t => {
  const { f, voice } = await playbackFixture(t);
  const pending = Promise.withResolvers<Buffer>();
  const synthesis = t.mock.method(f.speech, 'synthesize');
  synthesis.mock.mockImplementationOnce(() => pending.promise);
  const first = playback(voice, '古い。');
  const signal = synthesis.mock.calls[0].arguments[1];
  assert.deepEqual(voice.speak('https://example.org'), { status: 'empty' });
  assert.equal(signal.aborted, false);
  const second = playback(voice, '入れ替え。');
  const last = playback(voice, '最新。');
  assert.equal(signal.aborted, true);
  pending.resolve(Buffer.from('もう無効な音声'));
  assert.deepEqual(await Promise.all([first, second, last]), [false, false, true]);
  assert.deepEqual(f.played, ['最新。']);
});

test('an utterance awaiting silence when a question starts remains a separate turn', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const log = t.mock.method(logger, 'log', () => {});
  const { f, message, voice } = await playbackFixture(t);
  const startedAt = now;
  now = 1200;
  const question = askDiscordQuestion(f.client as unknown as Client, {
    channelId: message.channelId, requesterId: message.requesterId,
    voice: { ...voice, sourceId: message.id },
  }, { question: 'どの地域ですか？' }, { timeoutMs: 1000 });
  await setImmediate();
  assert.deepEqual(f.played, ['どの地域ですか？']);
  now = 1400;
  f.hooks.utterance('1', Buffer.from('大阪。'), recognition(t, '大阪。'), startedAt);
  await setImmediate();
  assert.deepEqual(f.conversation.mock.calls.map(c => c.arguments[0].content), ['開始', '大阪。']);
  now = 1500;
  f.talk('東京。');
  await setImmediate();
  assert.equal((await question).answer, '東京');
  assert.equal(f.conversation.mock.callCount(), 2);
  f.voice.leave(f.guild.id);
  // The 400 ms before segmentation must not appear in ASR waiting time.
  assert.ok(log.mock.calls.some(c => /発話確定後の待ち時間は平均 0 ms、最大 0 ms/.test(c.arguments.join(' '))));
});

test('a caller can answer during the question but not during the reply ahead of it', async t => {
  const f = fixture(t);
  await f.command('join');
  const first = Promise.withResolvers<void>();
  const question = Promise.withResolvers<void>();
  f.transport.play.mock.mockImplementationOnce(() => first.promise);
  f.transport.play.mock.mockImplementationOnce(async (_, _signal, onStart) => {
    onStart!();
    await question.promise;
  }, 1);
  let answer: string | undefined;
  f.conversation.mock.mockImplementation(async () => {});
  f.conversation.mock.mockImplementationOnce(async message => {
    void message.voice.speak('先の返事。');
    const result = await askDiscordQuestion(f.client as unknown as Client, {
      channelId: message.channelId, requesterId: message.requesterId,
      voice: { ...message.voice, sourceId: message.id },
    }, { question: 'どの地域ですか？' });
    answer = result.answer;
  });
  f.talk('天気は？');
  await setImmediate();
  f.talk('別の発話');
  await setImmediate();
  assert.equal(answer, undefined);
  first.resolve();
  await setImmediate();
  f.talk('東京。');
  await setImmediate();
  assert.equal(answer, '東京');
  assert.deepEqual(f.conversation.mock.calls.map(c => c.arguments[0].content), ['天気は？', '別の発話']);
  question.resolve();
});

test('late replies cannot speak after a participant leaves and rejoins', async t => {
  const f = fixture(t);
  await f.command('join');
  const deferred = Promise.withResolvers<void>();
  f.conversation.mock.mockImplementationOnce(async ({ voice }) => {
    await deferred.promise;
    voice.speak('古い返事');
  });
  f.talk('先の依頼');
  await setImmediate();
  f.move('1', null);
  f.move('1');
  await setImmediate();
  deferred.resolve();
  f.talk('新しい依頼');
  await setImmediate();
  assert.deepEqual(f.played, ['返事新しい依頼。']);
});
