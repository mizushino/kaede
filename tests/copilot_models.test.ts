import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { complete } from '../src/discord/commands/index.js';
import { CopilotAgent } from '../src/providers/copilot_agent.js';

function catalog(t: TestContext, env: NodeJS.ProcessEnv) {
  const original = process.env;
  process.env = env;
  t.after(() => { process.env = original; });
  const list = t.mock.fn(async () => [{ id: 'gpt-4.1', name: 'GitHub model' }]);
  t.mock.method(CopilotAgent, 'getClientManager', () => ({
    getClient: async () => ({ listModels: list }),
  }));
  return list;
}

const endpoint = { COPILOT_PROVIDER_BASE_URL: 'https://provider.invalid/v1/' };

test('Copilot lists keyless local models and autocomplete IDs without GitHub prices', async t => {
  const github = catalog(t, endpoint);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push(String(url));
    assert.equal(new Headers(options.headers).has('Authorization'), false);
    return Response.json({ data: [{ id: 'llama3' }, { id: 'gpt-4.1' }] });
  });
  const { models } = await CopilotAgent.listModels();
  assert.deepEqual(calls, ['https://provider.invalid/v1/models']);
  assert.deepEqual(models.map(m => [m.id, m.autocompleteLabel]), [['llama3', 'llama3'], ['gpt-4.1', 'gpt-4.1']]);
  assert.equal(models[1].inputCost, '-');
  const respond = t.mock.fn(async (_choices: unknown) => {});
  await complete({
    sessionScope: () => 'personal', models: () => CopilotAgent.listModels(),
  } as unknown as Parameters<typeof complete>[0], {
    commandName: 'model', options: { getFocused: () => 'llama' }, respond,
  } as unknown as Parameters<typeof complete>[1]);
  assert.deepEqual(respond.mock.calls[0].arguments[0], [{ name: 'llama3', value: 'llama3' }]);
  assert.equal(github.mock.callCount(), 0);
});

test('Copilot uses the optional custom key and the endpoint’s own prices and reasoning options', async t => {
  const github = catalog(t, { ...endpoint, COPILOT_PROVIDER_API_KEY: 'test-key' });
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer test-key');
    return Response.json({ data: [{ id: 'custom', pricing: { input: 3 }, reasoning: ['low', 'high'] }] });
  });
  const { models } = await CopilotAgent.listModels();
  assert.equal(models[0].inputCost, '$3 (-)');
  assert.equal(models[0].reasoning, 'low/high');
  assert.equal(github.mock.callCount(), 0);
});

test('Copilot never substitutes the GitHub catalog when custom model discovery is unavailable', async t => {
  const github = catalog(t, { ...endpoint, COPILOT_PROVIDER_API_KEY: 'test-key' });
  const replies = [
    new Response(null, { status: 401 }), Response.json({ data: [] }),
    Response.json({ data: [{}, null, { id: 5 }] }), new Response('unsupported'),
  ];
  t.mock.method(globalThis, 'fetch', async () => {
    if (!replies.length) throw new Error('offline');
    return replies.shift();
  });
  for (let i = 0; i < 5; i++) assert.deepEqual((await CopilotAgent.listModels()).models, []);
  assert.equal(github.mock.callCount(), 0);
});

test('Copilot without a custom endpoint keeps the SDK catalog and its price fallback', async t => {
  const github = catalog(t, {});
  t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected custom lookup'));
  const { models } = await CopilotAgent.listModels();
  assert.equal(github.mock.callCount(), 1);
  assert.equal(models[0].displayName, 'GitHub model');
  assert.equal(models[0].inputCost, '$2 ($0.5)');
});
