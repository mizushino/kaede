import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test, type TestContext } from 'node:test';
import type { ChatInputCommandInteraction } from 'discord.js';
import { SWITCH_EXIT } from '../src/cli/supervisor.js';
import { logger } from '../src/core/logger.js';
import { run as restart } from '../src/discord/commands/restart.js';
import type { Commands } from '../src/discord/commands/types.js';

function supervisor(t: TestContext) {
  const original = process.env;
  process.env = { ...original, pm_id: '0', AGENT: 'first', KAEDE_BOT_LIST: '["first","second"]', BOT_ADMIN_IDS: '123' };
  t.after(() => { process.env = original; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const exits: unknown[] = [];
  t.mock.method(process, 'exit', (code: unknown) => exits.push(code));
  const writes: string[] = [];
  t.mock.method(fs, 'fstatSync', () => ({ isFile: () => true, nlink: 0, size: writes.length }));
  t.mock.method(fs, 'writeSync', (fd: number, bytes: Buffer) => {
    assert.equal(fd, 0);
    writes.push(bytes.toString());
    return bytes.length;
  });
  const ctx = { counter: { flush() {} } } as unknown as Commands;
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
