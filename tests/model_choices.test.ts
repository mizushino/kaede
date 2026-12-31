import assert from 'node:assert/strict';
import { test } from 'node:test';
import { providers } from '../src/core/config.js';
import { codexModelIds, modelChoices } from '../src/core/model_choices.js';

test('the setup wizard offers offline model examples for each provider', () => {
  for (const provider of providers) {
    const models = modelChoices({ AGENT_PROVIDER: provider });
    assert.ok(models.length > 1, provider);
    assert.equal(new Set(models).size, models.length);
  }
  assert.deepEqual(modelChoices({}), modelChoices({ AGENT_PROVIDER: 'copilot' }));
  assert.ok(modelChoices({}).includes('claude-sonnet-4.6'));
  assert.ok(modelChoices({ AGENT_PROVIDER: 'claude' }).includes('sonnet'));
  assert.ok(modelChoices({ AGENT_PROVIDER: 'antigravity' }).some(id => id.startsWith('gemini-')));
});

test('Codex setup uses the shared list and respects only the selected bot’s override', () => {
  const policy = { AGENT_PROVIDER: 'codex', CODEX_MODELS: ' custom/a, ,custom/b,custom/a,unsafe\x1b[2J' };
  assert.deepEqual(modelChoices(policy), ['custom/a', 'custom/b']);
  assert.deepEqual(modelChoices({ AGENT_PROVIDER: 'codex' }), codexModelIds());
  assert.deepEqual(codexModelIds('  '), ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']);
  assert.deepEqual(modelChoices({ ...policy, AGENT_PROVIDER: 'claude' }), modelChoices({ AGENT_PROVIDER: 'claude' }));
});

test('BYOK presets follow the API type and dedicated growth endpoints have independent choices', () => {
  const byok = { AGENT_PROVIDER: 'copilot', COPILOT_PROVIDER_BASE_URL: 'https://example.invalid/v1' };
  const anthropic = { ...byok, COPILOT_PROVIDER_TYPE: 'anthropic' };
  assert.ok(modelChoices(anthropic).every(id => id.startsWith('claude-')));
  assert.ok(modelChoices({ ...byok, COPILOT_PROVIDER_TYPE: 'azure' }).every(id => id.startsWith('gpt-')));
  assert.ok(modelChoices(byok).includes('llama3'));
  assert.deepEqual(modelChoices(anthropic, true), modelChoices({ AGENT_PROVIDER: 'codex', CODEX_MODELS: 'custom' }, true));
  assert.ok(modelChoices(anthropic, true).includes('llama3'));
});
