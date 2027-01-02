import assert from 'node:assert/strict';
import fs from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Client as DiscordClient } from 'discord.js';
import type { RequestCounter } from '../src/core/counter.js';
import { FunctionService } from '../src/core/function_service.js';
import type { QueuedMessage } from '../src/core/messages.js';
import type { Messenger } from '../src/core/messenger.js';
import { activeRequest, bindMcpQueue, deferReplyIfPending, type ActiveRequest } from '../src/core/queue_state.js';
import { Scheduler } from '../src/core/scheduler.js';
import { DiscordMessenger } from '../src/discord/messenger.js';
import { scheduleTarget } from './fixtures/schedule_target.js';
import { createTools as copilotTools } from '../src/core/tools.js';
import { discordMcp, forgetTools, invokeBridge, serveTools } from '../src/mcp/bridge.js';
import { DiscordTools } from '../src/mcp/discord_tools.js';
import { createTools } from '../src/mcp/tools.js';
import { McpAgent } from '../src/providers/mcp_agent.js';
import { BaseProvider } from '../src/providers/provider.js';
import { attachmentBytes } from '../src/security/attachments.js';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'kaede-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const temp = path.join(root, 'state', 'tmp');
  fs.mkdirSync(workspace);
  fs.mkdirSync(temp, { recursive: true });
  return { root, workspace, temp, env: { WORKSPACE_DIR: workspace, TEMPORARY_DIR: temp } };
}

test('stdio MCP uses the bot tools, private schedules and revocable session over loopback', async t => {
  const { root, workspace } = fixture(t);
  const original = process.env;
  process.env = { ...original, ENABLE_FUNCTION_TOOLS: '0', ENABLE_SCHEDULE_TOOLS: '1',
    DISCORD_BOT_TOKEN: 'private', GROWTH_API_KEY: 'private' };
  t.after(() => { process.env = original; });
  const channel = { id: '123', name: 'test', type: 0 };
  const discord = {
    user: { id: '1' }, channels: { fetch: async () => scheduleTarget('456') },
    guilds: { fetch: async (id: string) => {
      if (id !== '456') throw new Error('private Discord error');
      return { channels: { fetch: async () => new Map([[channel.id, channel]]) } };
    } },
  } as unknown as DiscordClient;
  const scheduler = Scheduler.forManagement(path.join(root, 'state/schedules.json'), workspace);
  const tools = createTools(discord, scheduler, new FunctionService(path.join(workspace, 'functions')));
  const sessions: string[] = [];
  const close = await serveTools(async (name, args, key) => {
    sessions.push(key);
    return tools(name, args, key);
  });
  t.after(close);
  const cwd = process.cwd();
  process.chdir(workspace);
  let launch;
  try { launch = discordMcp('chat'); }
  finally { process.chdir(cwd); }
  assert.deepEqual(Object.keys(launch.env).sort(),
    ['ENABLE_FUNCTION_TOOLS', 'ENABLE_SCHEDULE_TOOLS', 'KAEDE_MCP_PORT', 'KAEDE_MCP_TOKEN']);
  assert.equal(launch.env.KAEDE_MCP_TOKEN, discordMcp('chat').env.KAEDE_MCP_TOKEN);
  const client = new Client({ name: 'offline', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ ...launch, cwd: workspace }));
  const names = (await client.listTools()).tools.map(tool => tool.name);
  assert.ok(names.includes('get_channels') && names.includes('add_schedule'));
  assert.ok(!names.includes('add_reaction') && !names.includes('remove_reaction'));
  assert.ok(!names.includes('run_func'));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text: string }[];
    assert.equal(content[0].type, 'text');
    return JSON.parse(content[0].text);
  };
  await assert.rejects(call('run_func'), /Unknown tool/);
  const query = { serverId: '456', sessionKey: 'forged' };
  assert.deepEqual(await call('get_channels', query), [channel]);
  assert.deepEqual(sessions, ['chat']);
  await assert.rejects(call('get_channels', { serverId: 'other' }), error =>
    error instanceof Error && /Discord tool failed/.test(error.message) && !error.message.includes('private'));

  assert.ok(names.includes('stop_speaking'));
  assert.ok(names.includes('slash_command'));
  await assert.rejects(call('slash_command', { command: '/scope' }), /Discord tool failed/);
  await assert.rejects(call('stop_speaking'), /Discord tool failed/);
  const participant = new AbortController();
  const slashCommand = t.mock.fn(async () => ({ message: 'current model' }));
  const speak = t.mock.fn(async () => false);
  const stopSpeaking = t.mock.fn(() => true);
  const turn: ActiveRequest = {
    channelId: channel.id, requesterId: '7', kind: 'voice', queue: [], model: 'test',
    signal: new AbortController().signal, slashCommand,
    voice: { sourceId: '8', signal: participant.signal, speak, stopSpeaking, failed() {} },
    meter: { sent: 0, sentMessages: t.mock.fn() },
  };
  const unbind = bindMcpQueue('chat', turn);
  try {
    assert.deepEqual(await call('slash_command', { command: '/model get' }), { message: 'current model' });
    for (const args of [{ command: '/restart' }, { command: '/voice join', userId: '8' },
      { command: '/voice join', channelId: '9' }, { command: '/scope', mode: 'global' },
      { command: '/model get', model_id: 'next' }, { command: '/voice volume', percent: 101 }]) {
      await assert.rejects(call('slash_command', args), /Discord tool failed/);
    }
    assert.equal(turn.discordActionCompleted, undefined);
    const reply = { channelId: channel.id, content: '続きです。' };
    assert.equal((await call('send_message', { ...reply, interrupt: false })).voiceQueued, true);
    assert.equal((await call('send_message', { ...reply, interrupt: true })).voiceQueued, true);
    await assert.rejects(call('send_message', { ...reply, interrupt: 'false' }), /Discord tool failed/);
    assert.deepEqual(speak.mock.calls.map(c => c.arguments), [[reply.content, 'continuation'], [reply.content, 'reply']]);
    assert.deepEqual(await call('stop_speaking'), { success: true, stopped: true });
    assert.ok(turn.discordActionCompleted);
    participant.abort();
    await assert.rejects(call('slash_command', { command: '/model get' }), /Discord tool failed/);
    assert.equal(slashCommand.mock.callCount(), 1);
    await assert.rejects(call('stop_speaking'), /Discord tool failed/);
    assert.equal(stopSpeaking.mock.callCount(), 1);
  } finally {
    unbind();
  }

  const entry = { cron: '0 9 * * *', channelId: channel.id, prompt: 'daily' };
  const add = (fields: Record<string, unknown>) => call('add_schedule', { ...entry, ...fields });
  for (const invalid of [{ cron: 'invalid' }, { prompt: '@template:../private' }, { channelId: '' }]) {
    await assert.rejects(add(invalid), /Discord tool failed/);
  }
  assert.deepEqual(scheduler.list(), []);
  const { schedule } = await add({});
  assert.deepEqual(schedule, { ...entry, id: schedule.id, enabled: true });
  assert.deepEqual(scheduler.list(), [schedule]);
  assert.deepEqual(await call('list_schedules'), { schedules: [schedule] });
  assert.deepEqual(await call('remove_schedule', { id: schedule.id }), { success: true });
  assert.deepEqual(scheduler.list(), []);
  assert.deepEqual(fs.readdirSync(workspace), []);

  const peer = discordMcp('other');
  const count = sessions.length;
  forgetTools('chat');
  assert.notEqual(discordMcp('chat').env.KAEDE_MCP_TOKEN, launch.env.KAEDE_MCP_TOKEN);
  await assert.rejects(call('get_channels', query), /Discord tool failed/);
  assert.equal(sessions.length, count);
  await invokeBridge('get_channels', query, peer.env);
  assert.equal(sessions.at(-1), 'other');
});

const pending = { channelId: '123', id: '222', author: 'private name', content: 'private follow-up' };
const draft = { channelId: '123', messageId: '111', content: 'deferred answer', imagePath: 'answer.png' };
const deferred = { queued: true, reason: 'new_messages_waiting', pendingCount: 1 };

test('MCP returns only a count and passes the draft and new input to the next turn once', async t => {
  const { workspace } = fixture(t);
  const messenger = {
    channelId: '123', async startTyping() {}, stopTyping() {}, clearStatus() {}, setIdle() {}, setStatus() {}, dispose() {},
    async sendError(error: string) { assert.fail(error); },
  } as unknown as Messenger;
  const discord = new DiscordTools({} as DiscordClient);
  const prompts: string[] = [];
  const results: unknown[] = [];
  let followup: Promise<void> | undefined;
  class Provider extends BaseProvider {
    readonly name = 'test';
    async sendPrompt(prompt: string) {
      prompts.push(prompt);
      if (prompts.length !== 1) return activeRequest(this.context.sessionKey)!.meter.sentMessages();
      followup = agent.processMessage(pending, ['private-url'], ['private-file']);
      const send = () => discord.sendMessage(draft, this.context.sessionKey);
      for (const result of await Promise.all([send(), send()])) results.push(JSON.parse(result.content[0].text));
    }
  }
  const counter = { startRequest() { return { sent: 0, sentMessages() { this.sent++; } }; } } as unknown as RequestCounter;
  const agent = new McpAgent({
    providerName: 'test', createProvider: args => new Provider(args), fatalAuthErrorMatch: '',
  }, messenger, workspace, 'model', counter, {} as Scheduler, 'chat');
  t.after(() => agent.dispose());
  await agent.processMessage({ id: '111', channelId: '123', author: 'first', content: 'question' }, []);
  await followup;
  assert.deepEqual(results, [deferred, deferred]);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[0], /private follow-up|deferred answer/);
  for (const text of [draft.content, 'replyTo: 111', draft.imagePath, pending.content]) {
    assert.equal(prompts[1].split(text).length, 2, text);
  }
  assert.match(prompts[1], /private-file/);
  assert.ok(prompts[1].indexOf(draft.content) < prompts[1].indexOf(pending.content));
  assert.deepEqual(agent.queue, []);
});

test('MCP queue bindings isolate sessions and ignore cleanup from a previous request', t => {
  const input = { message: pending, model: 'model', attachments: [], files: [] };
  const previous = [input];
  const current = [input, input];
  const options = { model: 'model', channelId: '123', meter: { sent: 0, sentMessages() {} } };
  const release = bindMcpQueue('chat', { ...options, queue: previous });
  const releaseCurrent = bindMcpQueue('chat', { ...options, queue: current });
  t.after(releaseCurrent);
  release();
  assert.equal(activeRequest('other'), undefined);
  assert.deepEqual(deferReplyIfPending(activeRequest('chat')!, draft), { ...deferred, pendingCount: 2 });
  assert.deepEqual(previous, [input]);
  assert.equal(current.length, 3);
  releaseCurrent();
  assert.equal(activeRequest('chat'), undefined);
});

test('Copilot defers distinct drafts in order without returning unread data or sending twice', async () => {
  const queue: QueuedMessage[] = [{ model: 'test', message: pending, attachments: ['private-url'], files: ['private-file'] }];
  let sent = 0;
  const receipt = {
    success: true, messagesSent: 1, channelId: '123', messageId: '333', messageIds: ['333'],
    username: 'bot', userId: '444',
  };
  const tools = copilotTools({
    model: 'test', scheduler: {} as Scheduler,
    request: () => ({ queue, model: 'test', channelId: '123', meter: { sent: 0, sentMessages() {} } }),
    messenger: { stopTyping() {}, async sendMessage() { sent++; return receipt; } } as unknown as Messenger,
  });
  const tool = tools.find(t => t.name === 'send_message')!;
  const send = async (content: string) => {
    const result = await tool.handler!({ ...draft, content } as never, {} as never) as { textResultForLlm: string };
    return JSON.parse(result.textResultForLlm);
  };
  for (const content of ['first', 'second', 'first']) assert.deepEqual(await send(content), deferred);
  assert.equal(sent, 0);
  assert.deepEqual(queue.map(item => item.message.kind), ['draft', 'draft', undefined]);
  assert.match(queue[0].message.content, /first/);
  assert.match(queue[1].message.content, /second/);
  assert.equal(queue[2].message, pending);
  queue.splice(0);
  assert.deepEqual(await send('updated'), receipt);
  assert.equal(sent, 1);
});

test('revocation during request upload prevents dispatch', async t => {
  let invoked = false;
  t.after(await serveTools(async () => { invoked = true; return {}; }));
  const { env } = discordMcp('closing');
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port: env.KAEDE_MCP_PORT, method: 'POST',
      headers: { authorization: 'Bearer ' + env.KAEDE_MCP_TOKEN, expect: '100-continue' },
    }, res => { res.resume(); resolve(res.statusCode); });
    req.once('error', reject);
    req.once('continue', () => {
      forgetTools('closing');
      req.end(JSON.stringify({ name: 'get_channels' }));
    });
    req.flushHeaders();
  });
  assert.equal(invoked, false);
  assert.equal(status, 403);
});

test('a session that closed during a tool call cannot receive its result', async t => {
  t.after(await serveTools(async (_name, _args, session) => {
    forgetTools(session);
    return { private: true };
  }));
  await assert.rejects(invokeBridge('get_messages', {}, discordMcp('closing').env), /rejected/);
});

test('attachments accept regular workspace and temporary files, rejecting state, links and oversized data', async t => {
  const { root, workspace, temp, env } = fixture(t);
  const file = path.join(workspace, 'image.png');
  const upload = path.join(temp, 'upload.png');
  fs.writeFileSync(file, 'image');
  fs.writeFileSync(upload, 'upload');
  for (const valid of ['image.png', file]) assert.deepEqual(await attachmentBytes(valid, env), Buffer.from('image'));
  assert.deepEqual(await attachmentBytes(upload, env), Buffer.from('upload'));
  const secret = path.join(root, 'state', 'private');
  fs.writeFileSync(secret, 'private');
  fs.mkdirSync(path.join(workspace, '.git'));
  fs.writeFileSync(path.join(workspace, '.git/config'), 'config');
  fs.symlinkSync(secret, path.join(workspace, 'link'));
  fs.symlinkSync(path.dirname(secret), path.join(temp, 'nested'), 'dir');
  fs.linkSync(secret, path.join(workspace, 'hardlink'));
  fs.writeFileSync(file, '');
  fs.truncateSync(file, 32 * 1024 * 1024 + 1);
  for (const invalid of [
    secret, '../state/private', '.git/config', 'link', 'hardlink', path.join(temp, 'nested/private'),
    workspace, temp, file,
  ]) await assert.rejects(attachmentBytes(invalid, env));
});

test('Copilot and MCP validate the same schedule edits and both report missing IDs as failures', async t => {
  const { root } = fixture(t);
  const scheduler = Scheduler.forManagement(path.join(root, 'schedules.json'));
  const client = { user: { id: '1' }, channels: { fetch: async (id: string) => id === '123' ? scheduleTarget() : null } } as unknown as DiscordClient;
  const native = copilotTools({ model: '', request: () => undefined, messenger: new DiscordMessenger(client, '123'), scheduler });
  const mcp = createTools(client, scheduler, new FunctionService(root));
  const call = async (name: string, args: unknown) => {
    const tool = native.find(tool => tool.name === name)!;
    return await tool.handler!(args as never, {} as never) as { resultType: string; textResultForLlm: string };
  };
  const entry = { cron: '0 8 * * *', channelId: '123', prompt: 'daily' };
  for (const invalid of [{ ...entry, channelId: '999' }, { ...entry, guildId: '4' }]) {
    assert.equal((await call('add_schedule', invalid)).resultType, 'failure');
    await assert.rejects(mcp('add_schedule', invalid, ''), /投稿先/);
  }
  assert.deepEqual(scheduler.list(), []);
  const added = await call('add_schedule', { ...entry, enabled: false, id: 'forged' });
  const { schedule } = JSON.parse(added.textResultForLlm);
  assert.equal(schedule.enabled, true);
  assert.notEqual(schedule.id, 'forged');
  assert.deepEqual(JSON.parse((await mcp('list_schedules', {}, '')).content[0].text), { schedules: [schedule] });
  const args = { id: schedule.id };
  assert.equal((await call('remove_schedule', args)).resultType, 'success');
  const missing = await call('remove_schedule', args);
  assert.equal(missing.resultType, 'failure');
  const other = await mcp('remove_schedule', args, '');
  assert.equal('isError' in other && other.isError, true);
  assert.equal(JSON.parse(other.content[0].text).error, missing.textResultForLlm);
});

test('a cancelled Copilot or MCP schedule addition cannot commit after channel lookup', async t => {
  const { root } = fixture(t);
  const scheduler = Scheduler.forManagement(path.join(root, 'schedules.json'));
  const entry = { cron: '0 8 * * *', channelId: '123', prompt: 'daily' };
  for (const adapter of ['copilot', 'mcp']) {
    const controller = new AbortController();
    const request = { channelId: '123', signal: controller.signal } as ActiveRequest;
    const client = { user: { id: '1' }, channels: { fetch: async () => {
      controller.abort();
      return scheduleTarget();
    } } } as unknown as DiscordClient;
    if (adapter === 'copilot') {
      const tools = copilotTools({ model: '', request: () => request, messenger: new DiscordMessenger(client, '123'), scheduler });
      const add = tools.find(tool => tool.name === 'add_schedule')!;
      const result = await add.handler!(entry as never, {} as never) as { resultType: string };
      assert.equal(result.resultType, 'failure');
    } else {
      const unbind = bindMcpQueue('cancel', request);
      try {
        await assert.rejects(createTools(client, scheduler, new FunctionService(root))('add_schedule', entry, 'cancel'),
          { name: 'AbortError' });
      } finally { unbind(); }
    }
    assert.ok(controller.signal.aborted);
    assert.deepEqual(scheduler.list(), []);
  }
});

test('Copilot rejects invalid send arguments before a pending draft can be queued', async () => {
  const request: ActiveRequest = {
    queue: [{ model: 'test', message: pending, attachments: [], files: [] }],
    model: 'test', channelId: '123', meter: { sent: 0, sentMessages() {} },
  };
  const tools = copilotTools({ model: 'test', request: () => request, messenger: { stopTyping() {} } as Messenger });
  const send = tools.find(t => t.name === 'send_message')!;
  const result = await send.handler!({ ...draft, interrupt: 'false' } as never, {} as never) as { resultType: string };
  assert.equal(result.resultType, 'failure');
  assert.equal(request.sendFailed, true);
  assert.equal(request.queue.length, 1);
});
