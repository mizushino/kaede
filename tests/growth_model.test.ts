import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { askModel, growthAiOrigin, usesAiReflection } from '../src/core/growth/model.js';
import { createPlanner } from '../src/core/growth/planner.js';
import { CopilotClientManager } from '../src/core/client.js';

const cli = fileURLToPath(new URL('fixtures/growth-cli.mjs', import.meta.url));
const base = {
  PATH: process.env.PATH, AGENT_MODEL: 'chat-model',
  DISCORD_BOT_TOKEN: 'test-discord', GROWTH_API_KEY: 'test-override',
};

test('Growth defaults to chat auth and tracks consent independently from model selection', () => {
  assert.equal(usesAiReflection({}), true);
  assert.equal(growthAiOrigin({ GROWTH_REFLECT_WITH_AI: '0' }), undefined);
  assert.match(growthAiOrigin({})!, /^copilot:/);
  const origin = growthAiOrigin({ AGENT_PROVIDER: 'claude' });
  assert.equal(origin, growthAiOrigin({ AGENT_PROVIDER: 'claude', GROWTH_MODEL: 'other' }));
  assert.notEqual(origin, growthAiOrigin({ AGENT_PROVIDER: 'claude', ANTHROPIC_BASE_URL: 'https://other.invalid' }));
  assert.notEqual(origin, growthAiOrigin({ AGENT_PROVIDER: 'codex' }));
  assert.equal(growthAiOrigin({ GROWTH_CHAT_URL: 'https://test.invalid/api' }), 'https://test.invalid');
});

test('custom URL gets only explicit Growth credentials and no provider fallback', async t => {
  const env = { ...base, AGENT_PROVIDER: 'codex', CODEX_PATH: cli, CODEX_API_KEY: 'test-codex',
    GROWTH_CHAT_URL: 'https://test.invalid/api', GROWTH_MODEL: 'custom-model' };
  const calls: Headers[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, env.GROWTH_CHAT_URL);
    assert.equal(JSON.parse(String(options.body)).model, env.GROWTH_MODEL);
    calls.push(new Headers(options.headers));
    return new Response(null, { status: 401 });
  });
  await assert.rejects(askModel(env, 'test', {}), /inference failed/);
  await assert.rejects(askModel({ ...env, GROWTH_API_KEY: '' }, 'test', {}), /inference failed/);
  assert.deepEqual(calls.map(h => h.get('authorization')), ['Bearer test-override', null]);
});

test('Copilot reflection reuses chat BYOK and returns a proposal without Discord tools', async t => {
  const env = { ...base, COPILOT_PROVIDER_BASE_URL: 'https://test.invalid', COPILOT_PROVIDER_API_KEY: 'test-byok' };
  const deleted: string[] = [];
  t.mock.method(CopilotClientManager.prototype, 'getClient', async () => ({
    createSession: async (options: any) => {
      assert.equal(options.model, 'chat-model');
      assert.equal(options.provider.apiKey, 'test-byok');
      assert.equal(options.provider.baseUrl, env.COPILOT_PROVIDER_BASE_URL);
      assert.deepEqual(options.availableTools, []);
      assert.equal(options.onPermissionRequest().kind, 'reject');
      return {
        sessionId: 'disposable',
        sendAndWait: async () => ({ data: { content: '```json\n{"source":"0","goal":"要約","lesson":"短く","steps":["concise"],"triggers":["要約"]}\n```' } }),
        disconnect: async () => {},
      };
    },
    deleteSession: async (id: string) => deleted.push(id),
  }));
  const result = await createPlanner(env)([{ id: '234', question: '要約', at: 1 }], []);
  assert.equal(result?.source, '234');
  assert.deepEqual(deleted, ['disposable']);
});

for (const provider of ['codex', 'claude', 'acp', 'antigravity']) {
  test(provider + ' uses its native SDK/CLI in an isolated turn', async () => {
    const env = {
      ...base, AGENT_PROVIDER: provider,
      CODEX_PATH: cli, CODEX_API_KEY: 'test-codex', CODEX_BASE_URL: 'https://codex.invalid',
      CLAUDE_COMMAND: cli, ANTHROPIC_API_KEY: 'test-claude',
      ANTIGRAVITY_COMMAND: cli, ACP_COMMAND: cli, ACP_ENV_SERVICE_KEY: 'test-acp',
      GROWTH_MODEL: provider === 'codex' ? 'growth-model' : '',
    };
    assert.deepEqual(await askModel(env, 'test', { value: 1 }), { ok: true });
  });
}

test('provider errors and malformed replies do not echo private input into diagnostics', async t => {
  const env = { ...base, GROWTH_CHAT_URL: 'https://test.invalid' };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (!calls++) throw new Error('provider stderr with private input');
    return Response.json({ choices: [{ message: { content: 'private input' } }] });
  });
  for (let i=0; i<2; i++) {
    await assert.rejects(askModel(env, 'test', {}), { message: 'Growth inference failed' });
  }
});
