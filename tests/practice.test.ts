import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BudgetExceeded, withControl } from '../src/growth/control.js';
import { growthCycle, progress } from '../src/growth/cycle.js';
import { GrowthChannels } from '../src/growth/store.js';
import { loadGrowthConfig } from '../src/growth/runner.js';
import { exercises, practice, studyHint } from '../src/growth/practice.js';
import { setPaused } from '../src/growth/stop.js';
import { remember, roadmap, week, weeklyGoal } from '../src/growth/strategy.js';

function fixture(t: TestContext) {
  const CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-training-'));
  t.after(() => fs.rmSync(CONFIG_DIR, { recursive: true, force: true }));
  return { CONFIG_DIR, AGENT_MODEL: 'local', GROWTH_TIMEZONE: 'UTC' };
}
const now = Date.UTC(2026, 11, 20);
const day = (time: number) => new Date(time).toISOString().slice(0,10);
const rows = exercises(day(now));
const correct = Object.fromEntries(rows.map(item => [item.id, item.answer]));
const initial = { ...correct, correction1: '?', correction2: '?' };

test('study on held-out tasks grades locally, scopes the tactic to model/topic/time, and survives restart', async t => {
  const env = fixture(t);
  let n = 0;
  assert.notDeepEqual(exercises('tomorrow'), rows);
  const solve = async (_: unknown, _prompt: string, data: unknown) => {
    const { tasks } = data as { tasks: {id: string; question: string; method?: string}[] };
    assert.equal(tasks.length, 18);
    assert.deepEqual(tasks.map(({id,question}) => ({id,question})), rows.map(({id,question}) => ({id,question})));
    assert.doesNotMatch(JSON.stringify(data), /answer|expected/);
    assert.equal(tasks.filter(q => q.method).length, n ? 3 : 0);
    return n++ ? correct : initial;
  };
  assert.match(await withControl(env, run => practice(env, run, now, solve)), /1\/3 → 3\/3　手順を採用/);
  assert.equal(await withControl(env, run => practice(env, run, now, solve)), '');
  assert.equal(n, 2);
  assert.match(studyHint(env, '訂正', now)!.lesson, /明示された訂正/);
  for (const overrides of [{ AGENT_MODEL: 'other' }, { GROWTH_CHAT_URL: 'https://example.org' },
    { GROWTH_TRAINING_ENABLED: '0' }, { GROWTH_CURIOSITY_ENABLED: '0' }, { GROWTH_REFLECT_WITH_AI: '0' }]) {
    assert.equal(studyHint({ ...env, ...overrides }, '訂正', now), undefined);
  }
  assert.equal(studyHint(env, '天気', now), undefined);
  assert.equal(studyHint(env, '訂正', now + week), undefined);
  setPaused(env, true);
  assert.equal(studyHint(env, '訂正', now), undefined);
  assert.match(progress(env), /手順を採用/);
});

test('incomplete evaluation can retry, losing a previous answer prevents adoption, and experiments are limited', async t => {
  const env = fixture(t);
  await assert.rejects(withControl({ ...env, GROWTH_MAX_EXPERIMENTS: '0' }, run =>
    practice(env, run, now, async () => assert.fail())), BudgetExceeded);
  await assert.rejects(withControl(env, run => practice(env, run, now, async () => ({}))), /Incomplete/);
  let n = 0;
  const solve = async () => n++ ? { ...correct, scope0: '?' } : initial;
  assert.match(await withControl(env, run => practice(env, run, now, solve)), /見送り/);
  assert.equal(studyHint(env, '訂正', now), undefined);
  await withControl(env, async run => assert.equal(run.available('experiments'), 4));
});

test('practice keeps more than four weeks of results', async t => {
  const env = { ...fixture(t), GROWTH_MAX_EXPERIMENTS: '35' };
  await withControl(env, async run => {
    for (let i = 0; i < 35; i++) {
      const date = now + i * 86_400_000;
      const answers = Object.fromEntries(exercises(day(date), i > 0).map(row => [row.id, row.answer]));
      await practice(env, run, date, async () => answers);
    }
    const records = JSON.parse(run.get('practice')!).records;
    assert.equal(records.length, 35);
    assert.equal(records[0].at, now);
  });
});

test('four-week plan uses new observations only, detects stagnation, reviews and respects owner changes', async t => {
  const env = fixture(t);
  await withControl(env, async run => {
    const current = { completed: 20, success: 13, corrected: 1, up: 2, down: 0, last: now };
    const step = (w: number, changed = {}, owner = '') => {
      const o = { ...current, ...changed };
      const at = now + w*week;
      weeklyGoal(run, { ...env, GROWTH_OBJECTIVES: owner }, o, at);
      return roadmap(run, o, at);
    };
    assert.match(step(0), /実行失敗.*第1週/);
    assert.match(step(1), /第2週/);
    assert.doesNotMatch(step(1, { last: now+week }), /停滞/);
    assert.doesNotMatch(step(2), /停滞/);
    assert.match(step(2, { last: now+2*week }), /停滞/);
    assert.doesNotMatch(step(3, { last: now+3*week, success: 19 }), /停滞/);
    assert.match(step(4, { success: 20 }), /35% → 0%/);
    assert.match(step(4, {}, 'private'), /管理者.*第1週/);
    assert.doesNotMatch(run.get('horizon')!, /private/);
    for (let i=0; i<3; i++) remember('base', 'test', 'owner', 'regression');
    assert.match(roadmap(run, current, Date.now()), /停滞/);
  });
});

test('nightly cycle isolates failed work, reports counts without personal data, and retries exactly that consumer', async t => {
  const env = { ...fixture(t), GROWTH_ENABLED: '1', GROWTH_SOURCE_ENABLED: '1', GROWTH_ISSUES_ENABLED: '1',
    GROWTH_OBJECTIVES: 'sensitiveObjective', GROWTH_REFLECT_WITH_AI: '0' };
  const open = () => new GrowthChannels(env.CONFIG_DIR, '1', async () => null);
  const store = open().forChannel('2');
  store.join('3');
  store.record('3','1','private text')!.failure('tool');
  const sources: number[] = [], issues: number[] = [];
  const actions = {
    source: async (_: unknown, e: { failures: number }) => {
      sources.push(e.failures);
      if (sources.length === 1) throw new Error('sensitiveFailure');
      return 'ok';
    },
    issues: async (_: unknown, e: { failures: number }) => { issues.push(e.failures); return 'ok'; },
    practice,
  };
  for (let i=0; i<3; i++) {
    const message = await growthCycle(env, loadGrowthConfig(env), open(), actions);
    assert.doesNotMatch(message, /private|sensitive/);
    if (!i) assert.match(message, /持ち越し/);
  }
  assert.deepEqual(sources, [1,1,0]);
  assert.deepEqual(issues, [1,0,0]);
  assert.doesNotMatch(progress(env), /private|sensitive/);
  assert.match(progress(env), /失敗1件/);
});

test('simultaneous starts share one exercise, a perfect result saves a call and unlocks harder transfer tasks', async t => {
  const env = fixture(t);
  const key = Promise.withResolvers<void>();
  const next = Promise.withResolvers<void>();
  let calls = 0;
  const solving = withControl(env, run => practice(env, run, now, async () => {
    calls++;
    key.resolve();
    await next.promise;
    return correct;
  }));
  await key.promise;
  assert.equal(await withControl(env, run => practice(env, run, now, async () => assert.fail())), '');
  next.resolve();
  assert.match(await solving, /全問正解/);
  assert.equal(calls, 1);
  const later = now + 86_400_000;
  const harder = exercises(day(later), true);
  assert.deepEqual(harder.slice(0,6), rows.slice(0,6));
  const result = await withControl(env, run => practice(env, run, later, async (_, _instructions, input) => {
    const tasks = (input as {tasks: {question: string}[]}).tasks;
    assert.deepEqual(tasks.map(t => t.question), harder.map(t => t.question));
    return Object.fromEntries(harder.map(t => [t.id,t.answer]));
  }));
  assert.match(result, /応用/);
});

test('a previously promoted procedure is suspended on poor transfer to fresh examples', async t => {
  const env = fixture(t);
  let calls = 0;
  await withControl(env, run => practice(env, run, now, async () => calls++ ? correct : initial));
  const tomorrow = now+86_400_000;
  assert.ok(studyHint(env, '訂正', tomorrow));
  const fresh = exercises(day(tomorrow));
  const bad = Object.fromEntries(fresh.map(t => [t.id, t.subject === 'correction' ? '?' : t.answer]));
  const report = await withControl(env, run => practice(env, run, tomorrow, async () => bad));
  assert.match(report, /再試験で停止「訂正の反映」/);
  assert.equal(studyHint(env, '訂正', tomorrow), undefined);
});
