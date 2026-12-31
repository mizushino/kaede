import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Values } from '../src/cli/files.js';
import { applyGrowthPreset, growthPreset } from '../src/cli/growth_presets.js';
import { usesAiReflection } from '../src/growth/model.js';
import { practiceEnabled } from '../src/growth/practice.js';
import { curiosityEnabled, loadGrowthConfig } from '../src/growth/runner.js';

test('growth presets round-trip and match the runtime switches', () => {
  for (const [preset, ai, practice, source] of [
    ['local', false, false, false],
    ['chat', true, false, false],
    ['training', true, true, false],
    ['source', true, true, true],
  ] as const) {
    const policy: Values = { BOT_ADMIN_IDS: '123,456' };
    applyGrowthPreset(policy, {}, preset);
    assert.equal(growthPreset(policy), preset);
    assert.equal(policy.GROWTH_ADMIN_IDS, '123,456');
    assert.equal(loadGrowthConfig(policy).learning, true);
    assert.equal(curiosityEnabled(policy), true);
    assert.equal(usesAiReflection(policy), ai);
    assert.equal(practiceEnabled(policy), practice);
    assert.equal(loadGrowthConfig(policy).source, source);
  }
});

test('legacy growth configurations use runtime defaults and retain nonstandard modes', () => {
  const enabled = { GROWTH_ENABLED: 'yes' };
  assert.equal(growthPreset({}), 'off');
  assert.equal(growthPreset(enabled), 'training');
  assert.equal(growthPreset({ ...enabled, GROWTH_REFLECT_WITH_AI: '0' }), 'local');
  for (const extra of [
    { GROWTH_CURIOSITY_ENABLED: '0' },
    { GROWTH_CHAT_URL: 'https://example.invalid/chat' },
    { GROWTH_MODEL: 'other' },
    { GROWTH_AUTO_APPLY: '1' },
    { GROWTH_PUSH: '1' },
    { GROWTH_SOURCE_ENABLED: '1', GROWTH_TRAINING_ENABLED: '0' },
    { GROWTH_SOURCE_ENABLED: '1', GROWTH_REFLECT_WITH_AI: '0' },
  ]) assert.equal(growthPreset({ ...enabled, ...extra }), 'custom');
});

test('a deliberately cleared growth admin list stays empty when the bot has admins', () => {
  const policy = { BOT_ADMIN_IDS: '123', GROWTH_ADMIN_IDS: '' };
  applyGrowthPreset(policy, {}, 'chat');
  assert.equal(policy.GROWTH_ADMIN_IDS, '');
});

test('disabling growth keeps settings, switching presets resets credentials and write permissions', () => {
  const original = {
    BOT_ADMIN_IDS: '123', GROWTH_ADMIN_IDS: '456', GROWTH_ENABLED: '1',
    GROWTH_CHAT_URL: 'https://example.invalid/chat', GROWTH_MODEL: 'other',
    GROWTH_CRON: 'off', GROWTH_SOURCE_ENABLED: '1', GROWTH_AUTO_APPLY: '1', GROWTH_PUSH: '1',
  };
  const policy: Values = { ...original };
  const secrets = { GROWTH_API_KEY: 'example', DISCORD_BOT_TOKEN: 'other' };
  applyGrowthPreset(policy, secrets, 'off');
  assert.equal(growthPreset(policy), 'off');
  assert.deepEqual(policy, { ...original, GROWTH_ENABLED: '0' });
  assert.equal(secrets.GROWTH_API_KEY, 'example');
  for (const preset of ['local', 'source']) {
    applyGrowthPreset(policy, secrets, preset);
    assert.equal(growthPreset(policy), preset);
    assert.equal(policy.GROWTH_ADMIN_IDS, '456');
    assert.equal(policy.GROWTH_CRON, 'off');
    assert.equal(policy.GROWTH_AUTO_APPLY, '0');
    assert.equal(policy.GROWTH_PUSH, '0');
    assert.equal(policy.GROWTH_CHAT_URL, undefined);
    assert.equal(policy.GROWTH_MODEL, undefined);
    assert.deepEqual(secrets, { DISCORD_BOT_TOKEN: 'other' });
  }
});
