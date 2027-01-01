import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { MessageManager, TextChannel, type ChatInputCommandInteraction, type Client } from 'discord.js';
import { logger } from '../src/core/logger.js';
import { Control } from '../src/growth/control.js';
import type { ActiveRequest } from '../src/core/queue_state.js';
import { DiscordBot } from '../src/discord/bot.js';
import { scheduleTarget } from './fixtures/schedule_target.js';
import { Scheduler } from '../src/core/scheduler.js';
import { getTasks } from 'node-cron';
import { sendDiscordMessage } from '../src/discord/delivery.js';
import { handleGrowthCommand, setupGrowth } from '../src/discord/growth.js';

function reflection(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-discord-reflection-'));
  const original = process.env;
  process.env = { ...original, CONFIG_DIR: dir, WORKSPACE_DIR: dir, GROWTH_REFLECT_WITH_AI: '1',
    GROWTH_CHAT_URL: 'https://test.invalid', GROWTH_MODEL: 'mock', GROWTH_MAX_RETRIES: '1' };
  t.after(() => {
    process.env = original;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const gateway = Object.assign(new EventEmitter(), { user: { id: '1' } });
  const channels = setupGrowth(gateway as unknown as Client, dir, () => {});
  const store = channels.forChannel('2');
  store.record('3', '1234', '天気を教えて');
  const run = async () => {
    let reply = '';
    await handleGrowthCommand({
      user: { id: '3' }, guildId: '4', channelId: '2', options: { getSubcommand: () => 'run' },
      deferReply: async () => {}, editReply: async (text: string | { content: string }) => {
        reply = typeof text === 'string' ? text : text.content;
      },
    } as unknown as ChatInputCommandInteraction, channels, () => {});
    return reply;
  };
  const profile = () => JSON.parse(fs.readFileSync(path.join(dir, 'memory/1/2/3.json'), 'utf8'));
  return { run, profile, store, channels };
}

for (const unavailable of [false, true]) {
  test('forget retries only the deletion receipt when Discord ' + (unavailable ? 'stays unavailable' : 'recovers'), async t => {
    const { channels, store } = reflection(t);
    const forget = t.mock.method(store, 'forget');
    const reset = t.mock.fn(() => {});
    const warnings = t.mock.method(logger, 'warn', () => {});
    const replies: string[] = [];
    await handleGrowthCommand({
      commandName: 'growth', user: { id: '3' }, guildId: '4', channelId: '2',
      options: { getSubcommand: () => 'forget' }, deferReply: async () => {},
      editReply: async ({ content }: { content: string }) => {
        replies.push(content);
        if (unavailable || replies.length === 1) throw new Error('private delivery error');
      },
    } as unknown as ChatInputCommandInteraction, channels, reset);
    assert.equal(store.session('3'), undefined);
    assert.equal(forget.mock.callCount(), 1);
    assert.equal(reset.mock.callCount(), 1);
    assert.match(replies[0], /学習データを削除しました/);
    assert.deepEqual(replies, [replies[0], replies[0]]);
    assert.equal(warnings.mock.callCount(), unavailable ? 1 : 0);
    assert.doesNotMatch(JSON.stringify(warnings.mock.calls.map(call => call.arguments)), /private|学習データ|forget failed/);
  });
}

const proposal = { source: '0', goal: '予報の確認', lesson: '降水確率を確認', triggers: ['天気'], steps: ['rain'] };
const response = (value: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });

test('growth run retries an invalid proposal within the metered budget and adopts only the valid result', async t => {
  const { run, profile } = reflection(t);
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    requests.push(String(options.body));
    return response(requests.length === 1 ? { ...proposal, descriptions: ['private draft'] } : proposal);
  });
  assert.match(await run(), /習得 1/);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests[1], /private draft/);
  assert.equal(profile().skills[0].source, '1234');
  assert.equal(profile().reports.length, 1);
  const control = new Control(process.env);
  try {
    for (const kind of ['calls', 'metered']) {
      assert.equal(control.db.prepare('SELECT n FROM usage WHERE kind=?').get(kind)?.n, 2);
    }
  } finally { control.db.close(); }
});

test('growth run separates AI failures from storage errors and leaves unverified evidence pending', async t => {
  const { run, profile } = reflection(t);
  const warnings = t.mock.method(logger, 'warn', () => {});
  const fetch = t.mock.method(globalThis, 'fetch', async () => response({ ...proposal, source: '77', goal: 'private draft' }));
  const reply = await run();
  assert.match(reply, /AI.*提案.*再試行/);
  assert.equal(fetch.mock.callCount(), 2);
  assert.doesNotMatch(reply, /保存先|private draft/);
  const logs = JSON.stringify(warnings.mock.calls.map(call => call.arguments));
  assert.match(logs, /source/);
  assert.doesNotMatch(logs, /private draft|天気|kaede-discord-reflection/);
  assert.ok(!profile().events[0].reviewed);
  assert.equal(profile().reports.length, 0);
  fetch.mock.mockImplementation(async () => new Response('private detail', { status: 401 }));
  assert.match(await run(), /AI.*設定/);
  assert.equal(fetch.mock.callCount(), 3);
  fetch.mock.mockImplementation(async () => response(proposal));
  assert.match(await run(), /習得 1/);
});

test('growth run never resends a forgotten conversation when a retry is due', async t => {
  const { run, store, profile } = reflection(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    store.forget('3');
    store.record('3', '5678', '次の依頼');
    return response({ ...proposal, steps: ['unknown'] });
  });
  assert.match(await run(), /経験 1 件/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(profile().events.map((e: { id: string }) => e.id), ['5678']);
  assert.ok(!profile().events[0].reviewed);
});

test('growth run logs a storage error code without leaking the file path or blaming the model', async t => {
  const { run, store } = reflection(t);
  const warnings = t.mock.method(logger, 'warn', () => {});
  t.mock.method(store, 'session', () => { throw Object.assign(new Error('/private/path'), { code: 'EACCES' }); });
  const reply = await run();
  assert.match(reply, /保存先/);
  assert.doesNotMatch(reply, /private|AI/);
  const logs = JSON.stringify(warnings.mock.calls.map(call => call.arguments));
  assert.match(logs, /EACCES/);
  assert.doesNotMatch(logs, /private/);
});

test('automatic learning routes complete replies and ratings to the right user and guild channel', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-discord-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const channel = Object.create(TextChannel.prototype);
  let id = 21;
  const author = { id: '1', username: 'wakaba' };
  channel.send = async () => ({ id: String(++id), author });
  const gateway = Object.assign(new EventEmitter(), {
    user: { id: '1' }, channels: { fetch: async () => channel },
  }) as unknown as Client;
  const reset = t.mock.fn(() => {});
  const channels = setupGrowth(gateway, dir, reset);
  const user = { id: '2', bot: false };
  const command = async (channelId: string, action: string, guildId: string | null = '3') => {
    let reply = '';
    const interaction = {
      guildId, channelId, user, options: { getSubcommand: () => action },
      deferReply: async () => {}, editReply: async (text: string | { content: string }) => {
        reply = typeof text === 'string' ? text : text.content;
      },
    };
    await handleGrowthCommand(interaction as unknown as ChatInputCommandInteraction, channels, reset);
    return reply;
  };
  assert.match(await command('30', 'status', null), /利用できません/);
  assert.equal(channels.forChannel('30').session(user.id), undefined);
  const first = channels.forChannel('10');
  const second = channels.forChannel('20');
  await command('10', 'status');
  assert.equal(first.session(user.id), undefined);
  first.record(user.id, '11', '服装');
  const question = '交通'.repeat(600);
  const content = '電車'.repeat(2200) + '終点';
  second.record(user.id, '21', question);
  const send = (requesterId: string, answer: string) => sendDiscordMessage(gateway,
    { channelId: '20', messageId: '21', content: answer },
    { channelId: '20', requesterId, meter: { sentMessages() {} } } as unknown as ActiveRequest);
  assert.deepEqual(await send(user.id, content), {
    success: true, messagesSent: 3, channelId: '20', messageId: '22', messageIds: ['22', '23', '24'],
    username: author.username, userId: author.id,
  });
  await send('99', '別の人への返信');
  let partial = false;
  channel.send = async () => {
    if (partial) throw new Error('failed to send the rest');
    partial = true;
    return { id: String(++id), author };
  };
  await assert.rejects(send(user.id, '途中'.repeat(1100)), /failed to send/);
  const file = path.join(dir, 'memory/1/20/2.json');
  const [record] = JSON.parse(fs.readFileSync(file, 'utf8')).events;
  assert.equal(record.question, question);
  assert.equal(record.answer, content);
  assert.equal(record.replyId, '22');
  assert.deepEqual(record.additionalReplyIds, ['23', '24']);
  assert.equal(second.session('99'), undefined);
  const rating = { message: { guildId: '3', id: '22', channelId: '20' }, emoji: { name: '👍' } };
  const reactions = gateway as unknown as EventEmitter;
  reactions.emit('messageReactionAdd', rating, user);
  assert.match(first.status(user.id), /👍 0/);
  assert.match(second.status(user.id), /👍 1/);
  const middle = { ...rating, message: { ...rating.message, id: '23' } };
  const last = { message: { ...rating.message, id: '24' }, emoji: { name: '👎' } };
  reactions.emit('messageReactionAdd', middle, user);
  reactions.emit('messageReactionRemove', rating, user);
  assert.match(second.status(user.id), /👍 1/);
  reactions.emit('messageReactionAdd', last, user);
  assert.match(second.status(user.id), /👍 0 .*👎 1/);
  reactions.emit('messageReactionRemove', last, user);
  assert.match(second.status(user.id), /👍 1/);
  reactions.emit('messageReactionRemove', middle, user);
  assert.match(second.status(user.id), /👍 0/);
  second.record(user.id, '27', '訂正です。バスです', '24');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).events[0].correction, '訂正です。バスです');
  const session = second.session(user.id);
  assert.match(await command('20', 'forget'), /次の依頼/);
  assert.equal(second.session(user.id), undefined);
  assert.ok(first.session(user.id));
  assert.deepEqual(reset.mock.calls[0].arguments, [session, '20']);
  second.record(user.id, '30', '新規の依頼');
  assert.notEqual(second.session(user.id), session);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).events.map((e: { id: string }) => e.id), ['30']);
  reset.mock.mockImplementation(() => { throw new Error('private detail'); });
  const reply = await command('10', 'forget');
  assert.equal(first.session(user.id), undefined);
  assert.match(reply, /会話履歴が残っている/);
  assert.doesNotMatch(reply, /private detail/);
});

function scopeFixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-discord-scope-'));
  const config = path.join(root, 'state');
  const original = process.env;
  process.env = { WORKSPACE_DIR: path.join(root, 'work'), CONFIG_DIR: config,
    TEMPORARY_DIR: path.join(root, 'tmp'), AGENT_NAME: 'test', GROWTH_ENABLED: '1' };
  t.after(() => {
    process.env = original;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const client = Object.assign(new EventEmitter(), { user: { id: '1' } });
  const channels = setupGrowth(client as unknown as Client, config, () => {});
  const open = () => {
    const bot = new DiscordBot();
    class FakeAgent {
      async dispose() {}
      async deleteSession() {}
      async processMessage() {}
    }
    Object.assign(bot, { growth: { channels, stop() {} }, agentClass: FakeAgent });
    return bot;
  };
  return { open, channels, client, file: path.join(config, 'session-scopes.json') };
}

for (const fails of [false, true]) {
  test('early reactions and corrections survive a split reply that ' + (fails ? 'fails' : 'completes'), async t => {
    const { channels, client } = scopeFixture(t);
    const channel = Object.create(TextChannel.prototype);
    const gateway = Object.assign(client, { channels: { fetch: async () => channel } }) as unknown as Client;
    const store = channels.forChannel('10');
    store.record('3', '100', '明日の予定は？');
    store.record('4', '101', '別の質問です');
    const read = () => JSON.parse(fs.readFileSync(path.join(process.env.CONFIG_DIR!, 'memory/1/10/3.json'), 'utf8')).events[0];
    const reaction = { message: { guildId: '9', id: '200', channelId: '10' }, emoji: { name: '👍' } };
    const author = { id: '3', bot: false };
    const last = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    let next = 200;
    channel.send = async () => {
      if (next === 202) {
        ready.resolve();
        await last.promise;
        if (fails) throw new Error('last part failed');
      }
      return { id: String(next++), author: client.user };
    };
    const content = 'あ'.repeat(4500);
    const sending = sendDiscordMessage(gateway, { channelId: '10', messageId: '100', content }, {
      channelId: '10', requesterId: '3', meter: { sentMessages() {} },
    } as ActiveRequest);
    await ready.promise;
    client.emit('messageReactionAdd', reaction, { id: '4', bot: false });
    assert.match(store.status('4'), /👍 0/);
    client.emit('messageReactionAdd', reaction, author);
    store.record('3', '102', '訂正です。今日です。', '201');
    assert.equal(read().feedback, 'up');
    assert.equal(read().correction, '訂正です。今日です。');
    assert.equal(read().replyId, undefined);
    assert.equal(read().answer, undefined);
    last.resolve();
    if (fails) await assert.rejects(sending, /last part failed/);
    else await sending;
    assert.equal(read().answer, fails ? undefined : content);
    assert.equal(read().feedback, 'up');
    assert.equal(read().correction, '訂正です。今日です。');
    client.emit('messageReactionRemove', reaction, author);
    assert.equal(read().feedback, undefined);
    store.feedback('3', '201', 'down');
    assert.equal(read().feedback, fails ? undefined : 'down');
  });
}

test('Discord delivers ratings and withdrawals for uncached replies after restart', async t => {
  const { open, channels } = scopeFixture(t);
  const before = channels.forChannel('10');
  before.record('3', '123', 'おはよう');
  before.reply('3', '123', '193', 'おはようございます');
  const bot = open();
  try {
    const client = bot.discord;
    Object.assign(client, { user: { id: '1' } });
    const channel = Object.create(TextChannel.prototype);
    Object.defineProperties(channel, {
      id: { value: '10' }, client: { value: client },
      guild: { value: { id: '9', client, members: { resolve: () => null } } },
    });
    channel.messages = new MessageManager(channel);
    client.channels.cache.set('10', channel);
    const store = setupGrowth(client, process.env.CONFIG_DIR!, () => {}).forChannel('10');
    const event = { guild_id: '9', channel_id: '10', message_id: '193', user_id: '3', emoji: { id: null, name: '👎' } };
    const actions = client['actions'];
    actions.MessageReactionAdd.handle({ ...event, member: { user: { id: '3', username: 'test', bot: false } } });
    assert.match(store.status('3'), /👎 1/);
    client.users.cache.clear();
    channel.messages.cache.clear();
    actions.MessageReactionRemove.handle(event);
    assert.match(store.status('3'), /👎 0/);
  } finally { await bot.shutdown(); }
});

test('removing a job during target validation or agent startup prevents the scheduled turn', async t => {
  const { open } = scopeFixture(t);
  const bot = open();
  const editor = Scheduler.forManagement(path.join(process.env.CONFIG_DIR!, 'schedules.json'));
  try {
    await bot['prepareScheduler']();
    const scheduler = bot['commands']().scheduler!;
    Object.assign(bot.discord, { user: { id: '1' } });
    const processMessage = t.mock.fn(async () => {});
    const openAgent = t.mock.method(bot, 'openAgent', async () => ({ processMessage }));
    const fetch = t.mock.method(bot.discord.channels, 'fetch', async () => scheduleTarget());
    const job = { channelId: '33', guildId: '3', cron: '0 0 * * *', prompt: 'scheduled request' };
    const first = scheduler.add(job);
    fetch.mock.mockImplementationOnce(async () => {
      assert.ok(editor.remove(first.id));
      return scheduleTarget();
    });
    await [...getTasks().values()][0].execute();
    assert.equal(openAgent.mock.callCount(), 0);
    const second = scheduler.add(job);
    openAgent.mock.mockImplementationOnce(async () => {
      assert.ok(editor.remove(second.id));
      return { processMessage };
    });
    await [...getTasks().values()][0].execute();
    assert.equal(openAgent.mock.callCount(), 1);
    assert.equal(processMessage.mock.callCount(), 0);
    scheduler.add(job);
    await [...getTasks().values()][0].execute();
    assert.equal(processMessage.mock.callCount(), 1);
  } finally {
    editor.dispose();
    await bot.shutdown();
  }
});

test('text and voice share the effective guild scope while GROWTH stays personal', async t => {
  const { open, channels, file } = scopeFixture(t);
  const bot = open();
  const ctx = bot['commands']();
  const message = (channelId: string, id: string, guildId: string | null = '3') =>
    ({ channelId, guildId, user: { id } }) as ChatInputCommandInteraction;
  const text = message('10', '2'), other = message('10', '4'), voice = message('20', '4');
  const dm = message('30', '2', null), otherGuild = message('40', '2', '5');
  const server = await ctx.agent(text);
  assert.equal(ctx.sessionScope(text), 'server');
  assert.equal(ctx.sessionScope(dm), 'personal');
  assert.equal(await ctx.agent(other), server);
  assert.equal(await bot['messageContext']().agent('20', '3', '4'), server);
  assert.equal(ctx.current(voice), server);
  assert.notEqual(await ctx.agent(dm), server);
  assert.notEqual(await ctx.agent(otherGuild), server);

  const store = channels.forChannel('10');
  assert.equal(store.session('2'), undefined);
  store.record('2', '1', '今日の献立');
  const prior = store.session('2');
  assert.ok(prior);
  assert.equal(store.session('4'), undefined);
  assert.equal(channels.forChannel('20').session('2'), undefined);
  assert.notEqual(bot['resolveSessionKey']('10', '3'), 'test_growth_' + prior);
  store.forget('2');
  await bot['resetGrowthSession'](prior, '10');
  assert.equal(ctx.current(text), server);

  ctx.setSessionScope('3', 'channel');
  assert.equal(ctx.sessionScope(voice), 'channel');
  assert.equal(ctx.sessionScope(otherGuild), 'server');
  assert.equal(ctx.current(text), undefined);
  const channel = await ctx.agent(text);
  assert.equal(await ctx.agent(other), channel);
  assert.notEqual(await ctx.agent(voice), channel);
  ctx.setSessionScope('3', 'server');
  assert.equal(ctx.current(voice), server);
  await ctx.clear(text);
  assert.equal(ctx.current(voice), undefined);
  ctx.setSessionScope('3', 'channel');
  assert.equal(ctx.current(text), channel);
  await bot.shutdown();

  const restarted = open();
  const commands = restarted['commands']();
  assert.equal(commands.sessionScope(text), 'channel');
  commands.setSessionScope('3', undefined);
  assert.equal(commands.sessionScope(text), 'server');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
  await restarted.shutdown();
});

test('unreadable scope settings never widen channel sharing or get overwritten', async t => {
  const { open, file } = scopeFixture(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'broken');
  const bot = open();
  const ctx = bot['commands']();
  assert.equal(ctx.sessionScope({ guildId: '3' } as ChatInputCommandInteraction), 'channel');
  assert.throws(() => ctx.setSessionScope('3', 'server'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'broken');
  await bot.shutdown();
});

test('only guilds selecting global on the same bot share text, voice and clear', async t => {
  const { open } = scopeFixture(t);
  const bot = open();
  const ctx = bot['commands']();
  const text = { channelId: '11', guildId: '1', user: { id: '91' } } as ChatInputCommandInteraction;
  const voice = { channelId: '22', guildId: '2', user: { id: '92' } } as ChatInputCommandInteraction;
  const third = { channelId: '33', guildId: '3', user: { id: '91' } } as ChatInputCommandInteraction;
  const dm = { channelId: '44', guildId: null, user: { id: '91' } } as ChatInputCommandInteraction;
  const original = await ctx.agent(text);
  ctx.setSessionScope('1', 'global');
  const shared = await ctx.agent(text);
  assert.notEqual(shared, original);
  assert.notEqual(await ctx.agent(voice), shared);
  ctx.setSessionScope('2', 'global');
  assert.equal(await bot['messageContext']().agent('22', '2', '92'), shared);
  assert.equal(ctx.current(voice), shared);
  assert.notEqual(await ctx.agent(third), shared);
  assert.notEqual(await ctx.agent(dm), shared);
  ctx.setSessionScope('1', undefined);
  assert.equal(ctx.current(text), original);
  await ctx.clear(voice);
  assert.equal(ctx.current(text), original);
  ctx.setSessionScope('1', 'global');
  assert.equal(ctx.current(text), undefined);
  await bot.shutdown();

  process.env.SESSION_SCOPE = 'global';
  const restarted = open();
  const commands = restarted['commands']();
  const global = await commands.agent(third);
  assert.equal(commands.current(voice), global);
  assert.equal(commands.sessionScope(dm), 'personal');
  assert.notEqual(await commands.agent(dm), global);
  const processSharedMessage = t.mock.method(global, 'processMessage');
  const job = { id: 'job', guildId: '3', channelId: '33', enabled: true, cron: '0 0 * * *', prompt: 'scheduled request' };
  Object.assign(restarted.discord, { user: { id: '1' } });
  const fetch = t.mock.method(restarted.discord.channels, 'fetch', async () => null);
  const openAgent = t.mock.method(restarted, 'openAgent');
  await restarted['onScheduleFire'](job, () => true);
  assert.equal(openAgent.mock.callCount(), 0);
  fetch.mock.mockImplementation(async () => scheduleTarget());
  await restarted['onScheduleFire'](job, () => true);
  assert.equal(openAgent.mock.callCount(), 1);
  assert.equal(processSharedMessage.mock.callCount(), 0);
  commands.setSessionScope('2', 'server');
  assert.notEqual(await commands.agent(voice), global);
  const key = restarted['resolveSessionKey']('33', '3');
  await restarted.shutdown();
  process.env.AGENT_NAME = 'another';
  const another = open();
  assert.notEqual(another['resolveSessionKey']('33', '3'), key);
  await another.shutdown();
});

test('only configured bot administrators may pause all guilds', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-discord-stop-'));
  const prior = { ...process.env };
  t.after(() => {
    for (const name of ['CONFIG_DIR', 'GROWTH_ADMIN_IDS']) {
      if (prior[name] === undefined) delete process.env[name];
      else process.env[name] = prior[name];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.CONFIG_DIR = dir;
  process.env.GROWTH_ADMIN_IDS = '777';
  const gateway = Object.assign(new EventEmitter(), { user: { id: '1' } });
  const channels = setupGrowth(gateway as unknown as Client, dir, () => {});
  const command = async (id: string, action: string) => {
    let reply = '';
    await handleGrowthCommand({
      user: { id }, guildId: '1', channelId: '2', options: { getSubcommand: () => action },
      deferReply: async () => {}, editReply: async ({ content }: { content: string }) => { reply = content; },
    } as unknown as ChatInputCommandInteraction, channels, () => {});
    return reply;
  };
  assert.match(await command('111', 'pause'), /管理者専用/);
  assert.match(await command('777', 'pause'), /停止/);
  assert.match(await command('111', 'resume'), /管理者専用/);
  assert.match(await command('777', 'doctor'), /停止中/);
  assert.match(await command('111', 'progress'), /管理者専用/);
  assert.match(await command('777', 'progress'), /練習の結果/);
  assert.match(await command('777', 'resume'), /再開/);
});
