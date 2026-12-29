import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { type Client, REST } from 'discord.js';
import { RequestCounter } from '../src/core/counter.js';
import { runDiscordOperation } from '../src/core/discord_api.js';
import { FunctionService } from '../src/core/function_service.js';
import { FunctionLoader } from '../src/core/functions.js';
import type { ActiveRequest } from '../src/core/queue_state.js';
import { DiscordMessenger } from '../src/discord/messenger.js';
import { createTools } from '../src/mcp/tools.js';
import { McpAgent } from '../src/providers/mcp_agent.js';
import { BaseProvider } from '../src/providers/provider.js';

function fixture(t: TestContext, requesterId = '42') {
  const env = process.env;
  process.env = { ...env, BOT_ADMIN_IDS: '42, 43', ENABLE_FUNCTION_TOOLS: '1', GROWTH_ENABLED: '0' };
  t.after(() => { process.env = env; });
  const calls: { url: string; method?: string; headers: unknown; body: unknown }[] = [];
  const replies: Response[] = [];
  const rest = new REST({ retries: 0, async makeRequest(url, options) {
    calls.push({ url, method: options.method, headers: options.headers, body: options.body });
    return replies.shift() ?? new Response(null, { status: 204 });
  } }).setToken('host-only');
  const client = { rest, token: 'host-only', channels: { fetch: async () => null },
    application: { owner: { id: '99' } } } as unknown as Client;
  const messenger = new DiscordMessenger(client, '123');
  const controller = new AbortController();
  let sent = 0;
  const request: ActiveRequest = {
    channelId: '123', requesterId, signal: controller.signal, queue: [], model: 'test',
    meter: { get sent() { return sent; }, sentMessages(count = 1) { sent += count; } },
    discordApi: operation => messenger.discordApi(operation, requesterId, controller.signal),
  };
  const run = (args: unknown) => runDiscordOperation(request, 'api', args);
  return { client, messenger, request, controller, run, calls, replies };
}

test('arbitrary Discord routes use bot auth, separate query values, JSON, audit reason and receipts', async t => {
  const { run, calls, replies, request } = fixture(t);
  replies.push(Response.json([{ id: '5', token: 'secret', url: 'https://discord.com/api/webhooks/5/secret',
    nested: { access_token: 'hidden' } }]));
  const result = await run({ method: 'GET', path: '/guilds/888/webhooks',
    query: { limit: 2, name: 'a & b', flag: false, ids: ['1', '2'] } });
  assert.deepEqual(result, { success: true, status: 200, data: [{ id: '5', token: '[redacted]',
    url: 'https://discord.com/api/webhooks/5/[redacted]', nested: { access_token: '[redacted]' } }] });
  assert.equal(request.discordActionCompleted, undefined);
  assert.equal(request.delivery, undefined);
  assert.equal(request.toolStarted, true);
  assert.equal(calls[0].url, 'https://discord.com/api/v10/guilds/888/webhooks?limit=2&name=a+%26+b&flag=false&ids=1&ids=2');
  const body = [{ id: '7', position: 1 }];
  assert.deepEqual(await run({ method: 'PATCH', path: '/guilds/888/roles', body, reason: '理由' }),
    { success: true, status: 204, data: null });
  assert.equal(request.discordActionCompleted, true);
  assert.equal(request.delivery, undefined);
  assert.deepEqual(JSON.parse(String(calls[1].body)), body);
  assert.equal((calls[1].headers as Record<string, string>)['X-Audit-Log-Reason'], encodeURIComponent('理由'));
  await run({ method: 'PUT', path: '/channels/123/messages/456/reactions/👍/@me' });
  await run({ method: 'DELETE', path: '/channels/123/messages/456/reactions/%F0%9F%91%8D/@me' });
  assert.equal(calls[2].url, 'https://discord.com/api/v10/channels/123/messages/456/reactions/%F0%9F%91%8D/@me');
  assert.equal(calls[3].url, calls[2].url);
  assert.equal(request.meter.sent, 0);
  await run({ method: 'POST', path: '/channels/123/messages', body: { content: 'hi' },
    files: [{ name: 'sample.txt', data: 'aGk=', contentType: 'text/plain' }] });
  const form = calls[4].body as FormData;
  assert.equal(await (form.get('files[0]') as File).text(), 'hi');
  assert.equal(form.get('payload_json'), '{"content":"hi"}');
  assert.equal(request.meter.sent, 1);
  assert.deepEqual(calls.map(c => c.method), ['GET', 'PATCH', 'PUT', 'DELETE', 'POST']);
  for (const call of calls) assert.equal((call.headers as Record<string, string>).Authorization, 'Bot host-only');
});

test('only the verified admin or fallback application owner may use the API', async t => {
  const { client, request, run, calls } = fixture(t, '99');
  const api = { method: 'GET', path: '/users/@me' };
  await assert.rejects(run(api), /BOT_ADMIN_IDS/);
  await assert.rejects(runDiscordOperation(request, 'edit_message',
    { channelId: '123', messageId: '456', content: 'changed' }), /BOT_ADMIN_IDS/);
  assert.equal(request.delivery, undefined);
  assert.equal(request.discordActionCompleted, undefined);
  assert.equal(calls.length, 0);
  delete process.env.BOT_ADMIN_IDS;
  await run(api);
  Object.assign(client, { application: { fetch: async () => ({ owner: { ownerId: '99' } }) } });
  await run(api);
  Object.assign(client, { application: { owner: { id: '100' } } });
  await assert.rejects(run(api), /BOT_ADMIN_IDS/);
  assert.equal(calls.length, 2);
});

test('untrusted worker output cannot configure the host, transport, identity or credentials', async t => {
  const { calls, run, controller, request } = fixture(t);
  const api = { method: 'GET', path: '/users/@me' };
  for (const path of ['https://other.example', '//host', '/a//b', '/a/../b', '/a/%2e%2e', '/a/%252e%252e',
    '/a/%2Ffoo', '/a/\\foo', '/a/%5Cfoo', '/a/%00', '/a/%', '/a?url=x', '/a#b', '/a\r\n']) {
    await assert.rejects(run({ ...api, path }), /Invalid/);
  }
  for (const overrides of [{ method: 'CONNECT' }, { requesterId: '42' }, { versioned: false }, { url: 'https://example.org' },
    { headers: { Authorization: 'not-allowed' } }, { auth: false }, { body: {} }, { query: { bad: {} } },
    { method: 'POST', files: [{ name: 'x', path: '/etc/passwd' }] }]) {
    await assert.rejects(run({ ...api, ...overrides }), /Invalid|Use query/);
  }
  await assert.rejects(runDiscordOperation(undefined, 'api', api), /No active/);
  await assert.rejects(runDiscordOperation({ ...request, requesterId: undefined }, 'api', api), /No active/);
  await assert.rejects(runDiscordOperation(request, 'edit_message',
    { channelId: '555', messageId: '456', content: 'changed' }), /Invalid/);
  controller.abort();
  await assert.rejects(run(api), { name: 'AbortError' });
  assert.equal(calls.length, 0);
});

test('Discord errors include status and code without credentials or a false acknowledgement', async t => {
  const { request, replies, calls } = fixture(t);
  replies.push(Response.json({ code: 50013, message: 'private URL or credentials' }, { status: 403 }));
  const input = { channelId: '123', messageId: '456', content: 'new text', result: 'edited' };
  await assert.rejects(runDiscordOperation(request, 'edit_message', input),
    { message: 'Discord API failed (HTTP 403, code 50013). Check parameters and bot permissions.' });
  assert.equal(request.discordActionCompleted, undefined);
  assert.equal(request.delivery, undefined);
  assert.equal(calls.length, 1);
  assert.equal(await runDiscordOperation(request, 'edit_message', input), 'edited');
  assert.equal(request.discordActionCompleted, true);
  assert.equal(calls[1].url, 'https://discord.com/api/v10/channels/123/messages/456');
  assert.equal(calls[1].method, 'PATCH');
  assert.deepEqual(JSON.parse(String(calls[1].body)), { content: 'new text', allowed_mentions: { parse: [] } });
});

test('a 401 on an unsupported route does not disable normal Discord replies or retry the action', async t => {
  const { client, calls, replies, run } = fixture(t);
  replies.push(Response.json({ message: 'Unauthorized', code: 0 }, { status: 401 }));
  await assert.rejects(run({ method: 'POST', path: '/example' }), /HTTP 401/);
  await client.rest.post('/channels/123/messages', { body: { content: 'normal reply' } });
  assert.equal(calls.length, 2);
  assert.equal((calls[1].headers as Record<string, string>).Authorization, 'Bot host-only');
});

test('empty, binary and large response bodies preserve successful status', async t => {
  const { replies, run } = fixture(t);
  replies.push(new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'application/octet-stream' } }),
    new Response('x'.repeat(256 * 1024 + 1)), new Response(null, { status: 204 }));
  const get = { method: 'GET', path: '/example' };
  assert.deepEqual(await run(get), { success: true, status: 200, data: { contentType: 'application/octet-stream', base64: 'AQID' } });
  assert.deepEqual(await run(get), { success: true, status: 200, data: null, truncated: true });
  assert.deepEqual(await run(get), { success: true, status: 204, data: null });
});

test('isolated workspace examples work through Copilot discovery and an authenticated MCP turn',
  { skip: process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch) }, async t => {
    const { client, messenger, calls, replies, request } = fixture(t);
    const root = mkdtempSync(path.join(tmpdir(), 'kaede-api-'));
    const counter = new RequestCounter(root);
    const functions = new FunctionService(path.join(root, 'functions'));
    const filename = 'api.ts';
    const invoke = createTools(client, undefined, functions);
    const errors = t.mock.method(messenger, 'sendError', async () => {});
    const input = { filename, tool: 'edit_own_message', args: { channelId: '123', messageId: '456', content: 'new' } };
    const results: unknown[] = [];
    class Provider extends BaseProvider {
      readonly name = 'test';
      async sendPrompt() {
        results.push(await invoke('run_func', input, this.context.sessionKey));
        throw new Error('disconnected after edit');
      }
    }
    const agent = new McpAgent({ providerName: 'test', createProvider: ctx => new Provider(ctx), fatalAuthErrorMatch: 'fatal' },
      messenger, root, 'model', counter, undefined, 'chat');
    t.after(async () => {
      await agent.dispose();
      counter.flush();
      rmSync(root, { recursive: true, force: true });
    });
    await functions.write(filename, readFileSync('examples/discord_api.ts', 'utf8'));
    const native = await new FunctionLoader(functions.functionsDir, () => request).loadTools({});
    assert.deepEqual(native.map(tool => tool.name), ['get_guild_roles', 'edit_own_message']);
    const standalone = await invoke('run_func', input, 'outside');
    assert.match(standalone.content[0].text, /No active/);
    assert.equal(calls.length, 0);
    replies.push(Response.json([{ id: '888' }]), Response.json({ id: '456', content: 'new' }));
    const read = await native[0].handler!({ guildId: '123' } as never, {} as never);
    assert.deepEqual(read, { success: true, status: 200, data: [{ id: '888' }] });
    await agent.processMessage({ id: '987', channelId: '123', author: 'admin', requesterId: '42', content: 'edit' }, []);
    assert.equal(errors.mock.callCount(), 0);
    assert.deepEqual(results, [{ content: [{ type: 'text', text: JSON.stringify({
      success: true, status: 200, data: { id: '456', content: 'new' },
    }) }] }]);
    assert.deepEqual(calls.map(call => call.method + ' ' + call.url), [
      'GET https://discord.com/api/v10/guilds/123/roles',
      'PATCH https://discord.com/api/v10/channels/123/messages/456',
    ]);
    assert.deepEqual(counter.getLogs().map(log => log.sent), [0]);
  });
