import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test, type TestContext } from 'node:test';
import { ChannelType, type ChatInputCommandInteraction } from 'discord.js';
import { scheduleTarget } from './fixtures/schedule_target.js';
import { SWITCH_EXIT } from '../src/cli/supervisor.js';
import { logger } from '../src/core/logger.js';
import { dispatch } from '../src/discord/commands/index.js';
import { run as functions } from '../src/discord/commands/functions.js';
import { run as restart } from '../src/discord/commands/restart.js';
import { command as scheduleCommand, run as schedule } from '../src/discord/commands/schedule.js';
import type { Commands } from '../src/discord/commands/types.js';

function supervisor(t: TestContext) {
  const original = process.env;
  process.env = { ...original, pm_id: '0', AGENT: 'first', KAEDE_BOT_LIST: '["first","second"]', BOT_ADMIN_IDS: '123' };
  t.after(() => { process.env = original; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const exits: unknown[] = [];
  const writes: string[] = [];
  t.mock.method(fs, 'fstatSync', () => ({ isFile: () => true, nlink: 0, size: writes.length }));
  t.mock.method(fs, 'writeSync', (fd: number, bytes: Buffer) => {
    assert.equal(fd, 0);
    writes.push(bytes.toString());
    return bytes.length;
  });
  const ctx = { async shutdownAndExit(code: number) { exits.push(code); } } as unknown as Commands;
  const interaction = {
    commandName: 'restart', user: { id: '123' }, options: { getString: () => 'second' },
    async deferReply() {}, async editReply() {},
  };
  return { ctx, interaction, writes, exits };
}

test('restart commits the exit before waiting for a failed Discord notification', async t => {
  const { ctx, interaction, writes, exits } = supervisor(t);
  const warned = t.mock.method(logger, 'warn', () => {});
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  interaction.editReply = async () => { started.resolve(); await pending.promise; };
  const result = restart(ctx, interaction as unknown as ChatInputCommandInteraction);
  await started.promise;
  assert.deepEqual(writes, [JSON.stringify({ target: 'second', userId: '123' })]);
  t.mock.timers.tick(1000);
  assert.deepEqual(exits, [SWITCH_EXIT]);
  pending.reject(new Error('Discord unavailable'));
  await result;
  t.mock.timers.tick(1000);
  assert.deepEqual(exits, [SWITCH_EXIT]);
  assert.equal(warned.mock.callCount(), 1);
});

test('a rejected switch never schedules an exit and a valid retry still works', async t => {
  const { ctx, interaction, writes, exits } = supervisor(t);
  interaction.user.id = '321';
  await assert.rejects(restart(ctx, interaction as unknown as ChatInputCommandInteraction), /Invalid restart/);
  t.mock.timers.tick(1000);
  assert.deepEqual(exits, []);
  assert.deepEqual(writes, []);
  interaction.user.id = '123';
  await restart(ctx, interaction as unknown as ChatInputCommandInteraction);
  t.mock.timers.tick(1000);
  assert.deepEqual(exits, [SWITCH_EXIT]);
  assert.equal(writes.length, 1);
});

const client = { user: { id: '1' }, channels: { fetch: async () => scheduleTarget() } };

test('schedule registration filters the channel picker and checks the resolved destination', async () => {
  const add = scheduleCommand.toJSON().options!.find(o => o.name === 'add')!;
  const picker = add.options.find(o => o.name === 'channel')!;
  assert.ok(!picker.channel_types.includes(ChannelType.GuildCategory));
  for (const [channel, allowed] of [
    [scheduleTarget(), true], [scheduleTarget('3', ChannelType.GuildVoice), true],
    [scheduleTarget('3', ChannelType.PublicThread), true], [scheduleTarget('4'), false],
    [scheduleTarget('3', ChannelType.GuildText, false), false],
    [scheduleTarget('3', ChannelType.PublicThread, false), false],
    [scheduleTarget('3', ChannelType.GuildCategory), false], [null, false],
  ] as const) {
    let saved = false;
    let reply = '';
    const scheduler = { add(entry: object) { saved = true; return { ...entry, id: 'job' }; } };
    await schedule({ scheduler } as unknown as Commands, {
      client: { ...client, channels: { fetch: async () => channel } }, guildId: '3',
      options: { getSubcommand: () => 'add', getString: () => 'example', getChannel: () => ({ id: '100' }) },
      async deferReply() {}, async editReply({ content }: { content: string }) { reply = content; },
    } as unknown as ChatInputCommandInteraction);
    assert.equal(saved, allowed);
    assert.match(reply, allowed ? /Schedule added/ : /❌/);
  }
});

for (const [run, sub, expected] of [
  [schedule, 'add', /Schedule added.*sched_123/],
  [schedule, 'remove', /Removed schedule/],
  [functions, 'delete', /Deleted function/],
  [functions, 'info', /example source/],
] as const) {
  test(`${sub} retries only the original result when Discord fails after the operation`, async t => {
    const action = t.mock.fn(() => sub === 'add'
      ? { id: 'sched_123', prompt: 'example', cron: '* * * * *', channelId: '100' }
      : 'example source');
    const ctx = {
      scheduler: { add: action, remove: action },
      functions: { resolve: async () => 'example.ts', read: action, delete: action },
    } as unknown as Commands;
    const replies: string[] = [];
    await run(ctx, {
      client, options: { getSubcommand: () => sub, getString: () => 'example', getChannel: () => ({ id: '100' }) },
      async deferReply() {},
      async editReply({ content }: { content: string }) {
        replies.push(content);
        if (replies.length === 1) throw new Error('Discord unavailable');
      },
    } as unknown as ChatInputCommandInteraction);
    assert.equal(action.mock.callCount(), 1);
    assert.match(replies[0], expected);
    assert.deepEqual(replies, [replies[0], replies[0]]);
  });
}

for (const [commandName, expected] of [
  ['clear', /リセットしました/], ['model', /変更しました/], ['scope', /サーバー全体/],
  ['summary', /受け付けました/], ['voice', /通話を終了しました/],
] as const) {
  test(commandName + ' reports a committed change twice without repeating it after a transient delivery error', async t => {
    const original = process.env;
    process.env = { ...original, BOT_ADMIN_IDS: '123' };
    t.after(() => { process.env = original; });
    const action = t.mock.fn(() => {});
    const ctx = {
      clear: action, setSessionScope: action, sessionScope: () => 'server',
      agent: async () => ({ setModel: action, processMessage: async () => action() }),
      promptLoader: { getPrompt: () => ({ name: 'summary', content: 'summarize' }) },
      voice: { leave: action },
    } as unknown as Commands;
    const replies: string[] = [];
    const deliver = async ({ content }: { content: string }) => {
      replies.push(content);
      if (replies.length === 1) throw new Error('temporary delivery error');
    };
    await dispatch(ctx, {
      commandName, guildId: '4', guild: { id: '4', voiceStates: { cache: new Map() } }, user: { id: '123' },
      options: { getSubcommand: () => commandName === 'voice' ? 'leave' : 'set',
        getString: (key: string) => key === 'effort' ? null : 'server' },
      async deferReply() {}, editReply: deliver, reply: deliver,
    } as unknown as ChatInputCommandInteraction);
    assert.equal(action.mock.callCount(), 1);
    assert.match(replies[0], expected);
    assert.deepEqual(replies, [replies[0], replies[0]]);
  });
}

test('failed schedule and function operations still report the failure', async () => {
  const fail = () => { throw new Error('Invalid cron'); };
  const ctx = {
    scheduler: { add: fail }, functions: { resolve: async () => 'example.ts', delete: fail },
  } as unknown as Commands;
  for (const [run, sub] of [[schedule, 'add'], [functions, 'delete']] as const) {
    const replies: string[] = [];
    await run(ctx, {
      client, options: { getSubcommand: () => sub, getString: () => 'example', getChannel: () => ({ id: '100' }) },
      async deferReply() {},
      async editReply({ content }: { content: string }) { replies.push(content); },
    } as unknown as ChatInputCommandInteraction);
    assert.equal(replies.length, 1);
    assert.match(replies[0], sub === 'add' ? /❌ Invalid cron/ : /❌ Failed to delete/);
  }
});
