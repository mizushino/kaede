import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as cron from 'node-cron';
import { GrowthRunner, loadGrowthConfig } from '../src/core/growth/runner.js';

test('Growth alone schedules a single daily cycle, with optional manual-only operation', () => {
  const base = { GROWTH_ENABLED: '1' };
  const config = loadGrowthConfig(base);
  assert.deepEqual(config, {
    learning: true, issues: false, source: false,
    cron: '0 3 * * *', timezone: 'Asia/Tokyo',
  });
  const actions = { reflect: async () => {} };
  const before = cron.getTasks().size;
  const runner = new GrowthRunner(config, actions);
  try {
    runner.start();
    runner.start();
    assert.equal(cron.getTasks().size, before + 1);
  } finally {
    runner.stop();
  }
  assert.equal(cron.getTasks().size, before);
  for (const env of [{}, { ...base, GROWTH_CRON: 'off' }, { ...base, GROWTH_ENABLED: '0', GROWTH_ISSUES_ENABLED: '1' }]) {
    const disabled = new GrowthRunner(loadGrowthConfig(env), actions);
    try {
      disabled.start();
      assert.equal(cron.getTasks().size, before);
    } finally {
      disabled.stop();
    }
  }
});

test('Growth ignores old report destinations and preserves scheduling and opt-in features', async () => {
  const env = {
    GROWTH_ENABLED: '1', GROWTH_REPORT_CHANNEL_ID: '56',
    GROWTH_CRON: '0 4 * * *', GROWTH_TIMEZONE: 'UTC', GROWTH_OBJECTIVES: '点検する',
  };
  const config = loadGrowthConfig(env);
  assert.equal('reportChannelId' in config, false);
  assert.equal(config.cron, '0 4 * * *');
  assert.equal(config.timezone, 'UTC');
  assert.equal(loadGrowthConfig({ ...env, GROWTH_SOURCE_ENABLED: '1' }).source, true);
  assert.equal(loadGrowthConfig({ ...env, GROWTH_CRON: 'off' }).cron, null);

  const calls: string[] = [];
  const actions = {
    reflect: async () => { calls.push('reflect'); },
  };
  await new GrowthRunner(config, actions).run();
  const noReport = loadGrowthConfig({ GROWTH_ENABLED: '1', GROWTH_ISSUES_ENABLED: '1' });
  assert.equal(noReport.issues, true);
  await new GrowthRunner(noReport, actions).run();
  const disabled = loadGrowthConfig({
    ...env, GROWTH_ENABLED: '0', GROWTH_ISSUES_ENABLED: '1', GROWTH_SOURCE_ENABLED: '1',
  });
  assert.equal(disabled.issues, false);
  assert.equal(disabled.source, false);
  await new GrowthRunner(disabled, actions).run();
  assert.deepEqual(calls, ['reflect', 'reflect']);
});

test('overlapping cycles are skipped', async () => {
  const calls: string[] = [];
  const gate = Promise.withResolvers<void>();
  const runner = new GrowthRunner(loadGrowthConfig({
    GROWTH_ENABLED: '1', GROWTH_ISSUES_ENABLED: '1', GROWTH_REPORT_CHANNEL_ID: '56', GROWTH_OBJECTIVES: '点検する',
  }), {
    reflect: async () => { calls.push('reflect'); await gate.promise; },
  });
  const first = runner.run();
  await runner.run();
  assert.deepEqual(calls, ['reflect']);
  gate.resolve();
  await first;
  await runner.run();
  assert.deepEqual(calls, ['reflect', 'reflect']);
});
