import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { askModel, growthAiOrigin, InputTooLarge, usesAiReflection } from '../src/growth/model.js';
import { PermanentFailure } from '../src/growth/control.js';
import { createPlanner } from '../src/growth/planner.js';
import { CopilotClientManager } from '../src/core/client.js';

const cli = fileURLToPath(new URL('fixtures/growth-cli.mjs', import.meta.url));
const base = {
  PATH: process.env.PATH, AGENT_MODEL: 'chat-model',
  DISCORD_BOT_TOKEN: 'test-discord', GROWTH_API_KEY: 'test-override',
};

test('Growth defaults to chat auth and distinguishes provider changes for practice', () => {
  assert.equal(usesAiReflection({}), true);
  assert.equal(growthAiOrigin({ GROWTH_REFLECT_WITH_AI: '0' }), undefined);
  assert.match(growthAiOrigin({})!, /^copilot:/);
  const origin = growthAiOrigin({ AGENT_PROVIDER: 'claude' });
  assert.equal(origin, growthAiOrigin({ AGENT_PROVIDER: 'claude', GROWTH_MODEL: 'other' }));
  assert.notEqual(origin, growthAiOrigin({ AGENT_PROVIDER: 'claude', ANTHROPIC_BASE_URL: 'https://other.invalid' }));
  assert.notEqual(origin, growthAiOrigin({ AGENT_PROVIDER: 'codex' }));
  assert.equal(growthAiOrigin({ GROWTH_CHAT_URL: 'https://test.invalid/api' }), 'https://test.invalid');
});

test('reflection keeps full observations, links repeated corrections and summarizes the entire reviewed history', async t => {
  const env = { ...base, GROWTH_CHAT_URL: 'https://test.invalid/api' };
  const question = '相談の内容です。'.repeat(90) + '今週の天気';
  const answer = '旅行の計画です。'.repeat(90) + '金曜日まで';
  const correction = '訂正があります。'.repeat(90) + '土曜日まで';
  const reviewed = Array.from({ length: 130 }, (_, i) => ({
    id: String(i), at: i, reviewed: true, question, answer: '振り返り済みの回答',
  }));
  const events = Array.from({ length: 128 }, (_, i) => ({
    id: String(i + 130), at: i + 130,
    ...([0, 64, 127].includes(i) ? { question, answer, correction }
      : { question: [16, 108].includes(i) ? correction : 'メモ' + i }),
  }));
  let input = '';
  t.mock.method(globalThis, 'fetch', async (_url: string, request: RequestInit) => {
    input = JSON.parse(String(request.body)).messages[1].content;
    const proposal = { source: '127', goal: '予報の確認', lesson: '情報源を確認', triggers: ['天気'], steps: ['rain'] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(proposal) } }] });
  });
  const proposal = await createPlanner(env)([...reviewed, ...events], []);
  assert.equal(proposal?.source, events[127].id);
  assert.doesNotMatch(input, /振り返り済みの回答/);
  const sent = JSON.parse(input).events;
  assert.equal(sent.length, events.length);
  assert.deepEqual(sent[0], { id: '0', question, answer, correctionId: '16', previousMatches: 130 });
  assert.equal(sent[64].correctionId, '108');
  assert.deepEqual(sent[127], { id: '127', question, answer, correction, previousMatches: 130 });
});

test('local reflection finds repetition and literal operations at the end of long requests', async () => {
  const question = '旅行の計画です。'.repeat(90) + '明日の天気';
  const events = Array.from({ length: 130 }, (_, i) => ({
    id: String(i), at: i, question: i === 0 || i === 129 ? question : 'メモ' + i, reviewed: i < 129,
  }));
  const proposal = await createPlanner({ GROWTH_REFLECT_WITH_AI: '0', GROWTH_CURIOSITY_ENABLED: '0' })(events, []);
  assert.equal(proposal?.source, '129');
  assert.deepEqual(proposal?.steps, ['rain']);
});

test('only HTTP 413 signals an oversized input without exposing the response body', async t => {
  const env = { ...base, GROWTH_CHAT_URL: 'https://test.invalid/api' };
  let status = 413;
  t.mock.method(globalThis, 'fetch', async () => new Response('private message', { status }));
  await assert.rejects(askModel(env, 'test', {}), error =>
    error instanceof InputTooLarge && error instanceof PermanentFailure && !error.message.includes('private message'));
  status = 400;
  await assert.rejects(askModel(env, 'test', {}), error =>
    error instanceof PermanentFailure && !(error instanceof InputTooLarge));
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

test('Codex reflection uses the chat JSON endpoint without loading chat tools or history', async () => {
  const env = {
    ...base, AGENT_PROVIDER: 'codex', CODEX_PATH: cli, CODEX_API_KEY: 'test-codex',
    GROWTH_MODEL: 'growth-model',
    CODEX_CONFIG_JSON: JSON.stringify({
      openai_base_url: 'https://codex.invalid',
      mcp_servers: { chat: { command: 'chat-only' } }, features: { shell_tool: true },
      history: { persistence: 'save-all' }, web_search: 'live',
    }),
  };
  assert.deepEqual(await askModel(env, 'test', { value: 1 }), { ok: true });
});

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
