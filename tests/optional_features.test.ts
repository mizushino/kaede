import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Client } from 'discord.js';

test('disabled features stay unloaded and saved active schedules still run without management tools', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-features-'));
  const env = process.env;
  const loaded = new Set<string>();
  const hooks = registerHooks({
    load(url, context, next) {
      if (url.includes('/src/') || url.includes('node-cron')) loaded.add(url);
      return next(url, context);
    },
  });
  t.after(() => {
    hooks.deregister();
    process.env = env;
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env = {
    WORKSPACE_DIR: path.join(root, 'work'), CONFIG_DIR: path.join(root, 'state'), TEMPORARY_DIR: path.join(root, 'temp'),
    AGENT_PROVIDER: 'copilot', GROWTH_ENABLED: '0', ENABLE_SCHEDULE_TOOLS: '0', GROWTH_CRON: 'off',
  };
  const { DiscordBot } = await import('../src/discord/bot.js');
  const { definitions } = await import('../src/discord/commands/index.js');
  const { getDiscordToolContracts } = await import('../src/core/tool_contract.js');
  async function start() {
    const bot = new DiscordBot();
    bot.warmupProvider = async () => {};
    bot.discord.login = async () => {
      // Prevent real command registration and supply only the gateway data used on startup.
      delete process.env.DISCORD_BOT_TOKEN;
      Object.defineProperty(bot.discord, 'user', { value: { id: '123', setPresence() {} }, writable: true });
      bot.discord.emit('clientReady', bot.discord as Client<true>);
      return 'mock';
    };
    process.env.DISCORD_BOT_TOKEN = 'mock';
    try {
      await bot.start();
      const commands = (await definitions(bot['commands']())).map(c => c.name);
      const tasks = bot['scheduler']?.['tasks'].size;
      return { commands, tasks };
    } finally {
      delete process.env.DISCORD_BOT_TOKEN;
      await bot.shutdown();
    }
  }

  const file = path.join(root, 'state/schedules.json');
  const job = { id: 'one', channelId: '123', prompt: 'example', cron: '0 9 1 1 *' };
  const first = await start();
  assert.equal(first.tasks, undefined);
  assert.ok(!first.commands.includes('growth') && !first.commands.includes('schedule'));
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, JSON.stringify([{ ...job, enabled: false }]));
  assert.equal((await start()).tasks, undefined);
  assert.ok([...loaded].some(url => url.includes('/src/discord/bot.')));
  assert.deepEqual([...loaded].filter(url => /\/growth[/.]|\/schedule\w*\.|node-cron/.test(url)), []);

  fs.writeFileSync(file, JSON.stringify([{ ...job, enabled: true }]));
  const active = await start();
  assert.equal(active.tasks, 1);
  assert.ok(!active.commands.includes('schedule'));
  assert.ok(!getDiscordToolContracts().some(tool => tool.name === 'add_schedule'));
  assert.deepEqual([...loaded].filter(url => /\/growth[/.]/.test(url)), []);

  process.env.GROWTH_ENABLED = 'yes';
  process.env.ENABLE_SCHEDULE_TOOLS = '1';
  const enabled = await start();
  assert.ok(enabled.commands.includes('growth') && enabled.commands.includes('schedule'));
  assert.equal(enabled.tasks, 1);
});
