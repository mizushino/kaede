import assert from 'node:assert/strict';
import fs from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Client as DiscordClient } from 'discord.js';
import { FunctionService } from '../src/core/function_service.js';
import { Scheduler } from '../src/core/scheduler.js';
import { discordMcp, forgetTools, invokeBridge, serveTools } from '../src/mcp/bridge.js';
import { createTools } from '../src/mcp/tools.js';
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
    DISCORD_BOT_TOKEN: 'private', GROWTH_ISSUE_TOKEN: 'private' };
  t.after(() => { process.env = original; });
  const channel = { id: '123', name: 'test', type: 0 };
  const discord = {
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
