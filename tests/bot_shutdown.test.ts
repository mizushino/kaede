import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { TextChannel, type Client, type Interaction, type Message } from 'discord.js';
import { Bot } from '../src/core/bot.js';
import { RequestCounter } from '../src/core/counter.js';
import { beginDelivery, type ActiveRequest } from '../src/core/queue_state.js';
import { sendDiscordMessage } from '../src/discord/delivery.js';
import type { Messenger } from '../src/core/messenger.js';
import { DiscordBot } from '../src/discord/bot.js';

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-shutdown-'));
  const env = process.env;
  process.env = {
    WORKSPACE_DIR: path.join(root, 'work'), TEMPORARY_DIR: path.join(root, 'temp'), CONFIG_DIR: path.join(root, 'config'),
    AGENT_PROVIDER: 'copilot', DISCORD_BOT_TOKEN: 'mock', GROWTH_ENABLED: '0', ENABLE_SCHEDULE_TOOLS: '0',
  };
  t.after(() => {
    process.env = env;
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function harness(t: TestContext) {
  setup(t);
  const created: string[] = [];
  const disposed: string[] = [];
  const shutdownProcess = t.mock.fn(async () => {});
  const hooks = { load: async () => {}, dispose: async (_id: string) => {}, clear: async () => {} };
  class Agent {
    static shutdownProcess = shutdownProcess;
    constructor(readonly messenger: Messenger) { created.push(messenger.channelId); }
    async dispose() { disposed.push(this.messenger.channelId); await hooks.dispose(this.messenger.channelId); }
    async deleteSession() { await hooks.clear(); }
  }
  class Harness extends Bot {
    async start() {}
    protected createMessenger(channelId: string) { return { channelId } as Messenger; }
    protected getBotId() { return 'mock'; }
    protected async loadAgentClass() {
      await hooks.load();
      this.agentClass = Agent as unknown as NonNullable<typeof this.agentClass>;
    }
    open(id: string) { return this.getOrCreateAgent(id); }
    clear(id: string) { return this.clearAgent(id); }
  }
  return { bot: new Harness(), created, disposed, hooks, shutdownProcess };
}

test('shutdown refuses agent requests and /clear while other sessions are closing', async t => {
  const { bot, created, disposed, hooks, shutdownProcess } = harness(t);
  const gate = Promise.withResolvers<void>();
  hooks.dispose = () => gate.promise;
  await bot.open('first');
  const stopping = bot.shutdown();
  await setImmediate();
  try {
    await assert.rejects(bot.open('first'), /shutting down/);
    await assert.rejects(bot.open('second'), /shutting down/);
    await assert.rejects(bot.clear('third'), /shutting down/);
  } finally {
    gate.resolve();
    await Promise.all([stopping, bot.shutdown()]);
  }
  assert.deepEqual(created, ['first']);
  assert.deepEqual(disposed, ['first']);
  assert.equal(shutdownProcess.mock.callCount(), 1);
});

test('a failed session disposal still lets the remaining sessions and shared provider close', async t => {
  const { bot, disposed, hooks, shutdownProcess } = harness(t);
  hooks.dispose = async id => { if (id === 'first') throw new Error('failed'); };
  await bot.open('first');
  await bot.open('second');
  await bot.shutdown();
  assert.deepEqual(disposed, ['first', 'second']);
  assert.equal(shutdownProcess.mock.callCount(), 1);
});

test('finishing a delayed provider load cannot open an agent after shutdown', async t => {
  const { bot, created, hooks } = harness(t);
  const gate = Promise.withResolvers<void>();
  hooks.load = () => gate.promise;
  const opening = bot.open('channel');
  await bot.shutdown();
  gate.resolve();
  await assert.rejects(opening, /shutting down/);
  assert.deepEqual(created, []);
});

test('shutdown waits for an accepted clear but prevents the waiting turn from reopening the session', async t => {
  const { bot, created, hooks, shutdownProcess } = harness(t);
  const gate = Promise.withResolvers<void>();
  hooks.clear = () => gate.promise;
  await bot.open('channel');
  const clearing = bot.clear('channel');
  const opening = bot.open('channel');
  const stopping = bot.shutdown();
  await setImmediate();
  assert.equal(shutdownProcess.mock.callCount(), 0);
  gate.resolve();
  await Promise.all([clearing, assert.rejects(opening, /shutting down/), stopping]);
  assert.deepEqual(created, ['channel']);
  assert.equal(shutdownProcess.mock.callCount(), 1);
});

test('shutdown waits for all submitted Discord sends and flushes their receipts before disconnect', async t => {
  setup(t);
  const bot = new DiscordBot();
  const counter = bot['commands']().counter;
  const controller = new AbortController();
  const request = {
    channelId: '2', model: 'test', queue: [], signal: controller.signal, meter: counter.startRequest('test', 1),
  };
  const channel = Object.create(TextChannel.prototype);
  const receipts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let count = 0;
  channel.send = async () => {
    const index = count++;
    await receipts[index].promise;
    return { id: String(index), author: { id: '1', username: 'bot' } };
  };
  t.mock.method(bot.discord.channels, 'fetch', async () => channel);
  const disconnect = t.mock.method(bot.discord, 'destroy', async () => {});
  const sends = receipts.map(() => sendDiscordMessage(bot.discord, { channelId: '2', content: 'ok' }, request));
  await setImmediate();
  assert.equal(count, 2);
  controller.abort();
  const stopping = bot.shutdown();
  receipts[1].resolve();
  await sends[1];
  await setImmediate();
  assert.equal(disconnect.mock.callCount(), 0);
  receipts[0].resolve();
  await Promise.all([stopping, ...sends]);
  assert.equal(disconnect.mock.callCount(), 1);
  assert.equal(new RequestCounter(process.env.CONFIG_DIR!).getLogs()[0].sent, 2);
});

test('stalled deliveries share one shutdown deadline and never block the requested exit code', async t => {
  const { bot } = harness(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const exits: number[] = [];
  t.mock.method(process, 'exit', (code: number) => exits.push(code));
  const finish = ['one', 'two'].map(name => beginDelivery({ meter: bot['counter'].startRequest(name, 1) } as ActiveRequest));
  const pending = bot.shutdownAndExit(75);
  await setImmediate();
  t.mock.timers.tick(4999);
  await setImmediate();
  assert.deepEqual(exits, []);
  t.mock.timers.tick(1);
  await pending;
  assert.deepEqual(exits, [75]);
  finish.forEach(done => done());
  assert.equal(new RequestCounter(process.env.CONFIG_DIR!).getLogs().length, 2);
});

test('Discord ignores new gateway events and does not log in after shutdown during warmup', async t => {
  setup(t);
  const bot = new DiscordBot();
  const warming = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  bot.warmupProvider = async () => { warming.resolve(); await gate.promise; };
  const login = t.mock.method(bot.discord, 'login', async () => 'mock');
  const ready = bot['registerSlashCommands'] = t.mock.fn(async () => {});
  const interaction = t.mock.fn(() => false);
  const author = t.mock.fn(() => ({ bot: true }));
  const starting = bot.start();
  await warming.promise;
  const stopping = bot.shutdown();
  bot.discord.emit('clientReady', bot.discord as Client<true>);
  bot.discord.emit('interactionCreate', { isAutocomplete: interaction, isChatInputCommand: interaction } as unknown as Interaction);
  bot.discord.emit('messageCreate', { get author() { return author(); } } as unknown as Message<true>);
  gate.resolve();
  await Promise.all([starting, stopping]);
  for (const fn of [login, ready, author, interaction]) assert.equal(fn.mock.callCount(), 0);
});
