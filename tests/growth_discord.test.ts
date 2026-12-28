import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { handleGrowthCommand, setupGrowth } from '../src/discord/growth.js';

test('one gateway listener routes commands, replies and ratings to the current guild channel', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-discord-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const gateway = Object.assign(new EventEmitter(), { user: { id: '1' } });
  const reset = t.mock.fn(() => {});
  const channels = setupGrowth(gateway as unknown as Client, dir, reset);
  const user = { id: '2', bot: false };
  const command = async (channelId: string, action: string, guildId: string | null = '3') => {
    let reply = '';
    const interaction = {
      guildId, channelId, user, options: { getSubcommand: () => action },
      deferReply: async () => {}, editReply: async (text: { content: string }) => { reply = text.content; },
    };
    await handleGrowthCommand(interaction as unknown as ChatInputCommandInteraction, channels, reset);
    return reply;
  };
  await command('10', 'join');
  await command('20', 'join');
  await command('30', 'join', null);
  assert.equal(channels.forChannel('30').session(user.id), undefined);
  const first = channels.forChannel('10');
  const second = channels.forChannel('20');
  first.record(user.id, '11', '服装');
  second.record(user.id, '21', '交通');
  gateway.emit('messageCreate', {
    guildId: '3', channelId: '20', author: gateway.user, id: '22', content: '電車',
    reference: { messageId: '21' }, mentions: { repliedUser: user },
  });
  const rating = { message: { guildId: '3', id: '22', channelId: '20' }, emoji: { name: '👍' } };
  gateway.emit('messageReactionAdd', rating, user);
  assert.match(first.status(user.id), /👍 0/);
  assert.match(second.status(user.id), /👍 1/);
  gateway.emit('messageReactionRemove', rating, user);
  assert.match(second.status(user.id), /👍 0/);
  const session = second.session(user.id);
  await command('20', 'forget');
  assert.equal(second.session(user.id), undefined);
  assert.ok(first.session(user.id));
  assert.deepEqual(reset.mock.calls[0].arguments, [session, '20']);
  reset.mock.mockImplementation(() => { throw new Error('private detail'); });
  const reply = await command('10', 'forget');
  assert.equal(first.session(user.id), undefined);
  assert.match(reply, /会話履歴が残っている/);
  assert.doesNotMatch(reply, /private detail/);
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
      deferReply: async () => {}, editReply: async (text: string) => { reply = text; },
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
