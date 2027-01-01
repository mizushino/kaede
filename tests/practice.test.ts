import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CopilotClient } from '@github/copilot-sdk';
import { CopilotClientManager } from '../src/core/client.js';
import { growthAiOrigin } from '../src/growth/model.js';
import { BudgetExceeded, withControl } from '../src/growth/control.js';
import { growthCycle, progress } from '../src/growth/cycle.js';
import { GrowthChannels } from '../src/growth/store.js';
import { loadGrowthConfig } from '../src/growth/runner.js';
import { exercises, practice, practiceReport, studyHint } from '../src/growth/practice.js';
import { GrowthPaused, setPaused } from '../src/growth/stop.js';
import { digest, remember, roadmap, week, weeklyGoal } from '../src/growth/strategy.js';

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

function onlyModel(value: string) {
  const { models } = JSON.parse(value);
  const [model] = Object.keys(models);
  assert.equal(Object.keys(models).length, 1);
  return { model, ...models[model] };
}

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
    const { records } = onlyModel(run.get('practice')!);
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

test('nightly cycle isolates failed work, reports counts without personal data, and retries the workspace review', async t => {
  const env = { ...fixture(t), GROWTH_ENABLED: '1', GROWTH_SOURCE_ENABLED: '1',
    GROWTH_OBJECTIVES: 'sensitiveObjective', GROWTH_REFLECT_WITH_AI: '0' };
  const open = () => new GrowthChannels(env.CONFIG_DIR, '1', async () => null);
  const store = open().forChannel('2');
  store.record('3','1','private text')!.failure('tool');
  const sources: number[] = [];
  const actions = {
    source: async (_: unknown, e: { failures: number }) => {
      sources.push(e.failures);
      if (sources.length === 1) throw new Error('sensitiveFailure');
      return 'ok';
    },
    practice,
  };
  for (let i=0; i<3; i++) {
    const message = await growthCycle(env, loadGrowthConfig(env), open(), actions);
    assert.doesNotMatch(message, /private|sensitive/);
    if (!i) assert.match(message, /持ち越し/);
  }
  assert.deepEqual(sources, [1,1,0]);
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

async function promoted(t: TestContext) {
  const env = fixture(t);
  let calls = 0;
  await withControl(env, run => practice(env, run, now, async () => calls++ ? correct : initial));
  const tomorrow = now + 86_400_000;
  const fresh = Object.fromEntries(exercises(day(tomorrow)).map(item => [item.id, item.answer]));
  const poor = { ...fresh, correction0: '?', correction1: '?' };
  assert.ok(studyHint(env, '訂正', tomorrow));
  return { env, tomorrow, fresh, poor };
}

test('Copilot startup preserves CLI practice and never changes the parent model configuration', async t => {
  const { env } = await promoted(t);
  const manager = new CopilotClientManager(env);
  t.mock.method(CopilotClient.prototype, 'start', async () => {});
  t.mock.method(CopilotClient.prototype, 'stop', async () => {});
  await manager.getClient();
  manager.invalidate();
  assert.equal(Object.hasOwn(env, 'COPILOT_MODEL'), false);
  const bot = { ...env, COPILOT_MODEL: env.AGENT_MODEL };
  assert.ok(studyHint(bot, '訂正', now));
  assert.equal(studyHint({ ...bot, COPILOT_MODEL: 'different' }, '訂正', now), undefined);
  assert.equal(studyHint({ ...bot, AGENT_PROVIDER: 'codex' }, '訂正', now), undefined);
  await withControl(env, async run => {
    assert.equal(practiceReport(bot, run), practiceReport(env, run));
    assert.equal(await practice(bot, run, now, async () => assert.fail()), '');
  });
});

test('old bot and CLI practice histories merge once, using only the latest active methods', async t => {
  const { env, tomorrow, fresh } = await promoted(t);
  await withControl(env, async run => {
    const saved = JSON.parse(run.get('practice')!);
    const previous = digest(JSON.stringify(['conversation-v2', growthAiOrigin(env), null, null, env.AGENT_MODEL, env.AGENT_MODEL]));
    const { model, ...bot } = onlyModel(run.get('practice')!);
    saved.models[previous] = bot;
    delete saved.models[model];
    run.set('practice', JSON.stringify(saved));
    assert.ok(studyHint(env, '訂正', now));
    const earlier = now - 86_400_000;
    saved.models[model] = { active: {}, day: day(earlier), records: [{ ...bot.records[0], at: earlier }] };
    run.set('practice', JSON.stringify(saved));
    assert.ok(studyHint(env, '訂正', now));
    await practice(env, run, tomorrow, async () => fresh);
    const merged = onlyModel(run.get('practice')!);
    assert.equal(merged.model, model);
    assert.deepEqual(merged.records.map((r: { at: number }) => r.at), [earlier, now, tomorrow]);
  });
});

test('legacy practice migrates on a model switch without resetting the daily slot, history or tactics', async t => {
  const { env, tomorrow, fresh } = await promoted(t);
  const other = { ...env, AGENT_MODEL: 'other-provider-model' };
  await withControl(env, async run => {
    const legacy = onlyModel(run.get('practice')!);
    run.set('practice', JSON.stringify(legacy));
    run.set('lastCycle', '共通の報告\n' + practiceReport(env, run));
    const available = run.available('experiments');
    assert.equal(await practice(other, run, now, async () => assert.fail()), '');
    assert.equal(run.available('experiments'), available);
    assert.equal(run.get('practice'), JSON.stringify(legacy));
    assert.ok(studyHint(env, '訂正', now));
    assert.equal(studyHint(other, '訂正', now), undefined);
    assert.match(progress(other), /共通の報告/);
    assert.doesNotMatch(progress(other), /手順を採用|会話の確認テスト/);
    const report = await practice(other, run, tomorrow, async (_, _prompt, data) => {
      const { tasks } = data as { tasks: { method?: string }[] };
      assert.ok(tasks.every(task => !task.method));
      return fresh;
    });
    assert.match(report, /全問正解/);
    assert.equal(await practice(env, run, tomorrow, async () => assert.fail()), '');
    assert.equal(run.available('experiments'), available - 1);
    const value = run.get('practice')!;
    assert.doesNotMatch(value, /other-provider-model/);
    const { models, day: completed } = JSON.parse(value);
    assert.equal(completed, day(tomorrow));
    assert.equal(Object.keys(models).length, 2);
    assert.deepEqual({ model: legacy.model, ...models[legacy.model] }, legacy);
    assert.ok(practiceReport(env, run).includes(day(now)));
    assert.ok(practiceReport(other, run).includes(day(tomorrow)));
    assert.match(progress(other), /全問正解/);
    assert.doesNotMatch(progress(other), /手順を採用/);
    assert.equal(progress(env).match(/会話の確認テスト/g)?.length, 1);
  });
  const later = tomorrow + 86_400_000;
  assert.ok(studyHint(env, '訂正', later));
  assert.equal(studyHint(other, '訂正', later), undefined);
  await withControl(env, async run => {
    const result = await practice(env, run, later, async (_, _prompt, data) => {
      const { tasks } = data as { tasks: { method?: string }[] };
      assert.equal(tasks.filter(task => task.method).length, 3);
      return Object.fromEntries(exercises(day(later)).map(item => [item.id, item.answer]));
    });
    assert.match(result, /基礎/);
    assert.ok(practiceReport(other, run).includes(day(tomorrow)));
  });
});

test('the current cycle shows its practice result once and progress never reuses it for another model', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const env = { ...fixture(t), GROWTH_ENABLED: '1', GROWTH_SOURCE_ENABLED: '0' };
  const channels = new GrowthChannels(env.CONFIG_DIR, '1', async () => null);
  const message = await growthCycle(env, loadGrowthConfig(env), channels, {
    source: async () => assert.fail(),
    practice: (model, run, at) => practice(model, run, at, async () => correct),
  });
  assert.match(message, /全問正解/);
  assert.equal(progress(env).match(/全問正解/g)?.length, 1);
  const other = progress({ ...env, AGENT_MODEL: 'another' });
  assert.match(other, /別のモデル設定で完了/);
  assert.doesNotMatch(other, /全問正解/);
});

test('a failed comparison on a returning model withdraws only its tactic and preserves the last completed day', async t => {
  const { env, tomorrow, fresh, poor } = await promoted(t);
  const other = { ...env, AGENT_MODEL: 'other' };
  const later = tomorrow + 86_400_000;
  await withControl(env, async run => {
    let calls = 0;
    await practice(other, run, tomorrow, async () => calls++ ? fresh : poor);
    assert.ok(studyHint(other, '訂正', later));
    const answers = Object.fromEntries(exercises(day(later)).map(item => [item.id, item.answer]));
    calls = 0;
    await assert.rejects(practice(env, run, later, async () => {
      if (calls++) throw new Error('comparison failed');
      return { ...answers, correction0: '?', correction1: '?' };
    }), /comparison failed/);
    assert.equal(studyHint(env, '訂正', later), undefined);
    assert.ok(studyHint(other, '訂正', later));
    assert.equal(JSON.parse(run.get('practice')!).day, day(tomorrow));
    assert.equal(await practice(env, run, tomorrow, async () => assert.fail()), '');
    assert.match(await practice(other, run, later, async () => answers), /全問正解/);
    assert.equal(await practice(env, run, later, async () => assert.fail()), '');
    assert.equal(studyHint(env, '訂正', later), undefined);
  });
});

test('a previously promoted procedure is suspended on poor transfer to fresh examples', async t => {
  const { env, tomorrow, poor } = await promoted(t);
  const report = await withControl(env, run => practice(env, run, tomorrow, async () => poor));
  assert.match(report, /再試験で停止「訂正の反映」/);
  assert.equal(studyHint(env, '訂正', tomorrow), undefined);
});

test('a successful comparison can replace a withdrawn method', async t => {
  const { env, tomorrow, poor, fresh } = await promoted(t);
  let calls = 0;
  const report = await withControl(env, run => practice(env, run, tomorrow, async () => {
    if (!calls++) return poor;
    assert.equal(studyHint(env, '訂正', tomorrow), undefined);
    return fresh;
  }));
  assert.match(report, /再試験で停止「訂正の反映」.*手順を採用/);
  assert.match(studyHint(env, '訂正', tomorrow)!.lesson, /古い条件/);
});

for (const failure of ['provider', 'incomplete', 'deadline', 'pause'] as const) {
  test('failed practice comparison keeps the withdrawal and allows a same-day retry: ' + failure, async t => {
    const { env, tomorrow, fresh, poor } = await promoted(t);
    let calls = 0;
    await assert.rejects(withControl(env, run => practice(env, run, tomorrow, async () => {
      if (!calls++) return poor;
      if (failure === 'provider') throw new Error('comparison failed');
      if (failure === 'incomplete') return {};
      if (failure === 'deadline') Object.defineProperty(run, 'deadline', { value: 0 });
      else {
        setPaused(env, true);
        setPaused(env, false);
      }
      return fresh;
    })), failure === 'deadline' ? BudgetExceeded : failure === 'pause' ? GrowthPaused : /comparison failed|Incomplete/);
    assert.equal(calls, 2);
    assert.equal(studyHint(env, '訂正', tomorrow), undefined);
    await withControl(env, async run => {
      const previous = JSON.parse(run.get('practice')!);
      assert.equal(previous.day, day(now));
      assert.equal(onlyModel(run.get('practice')!).records.length, 1);
      const result = await practice(env, run, tomorrow, async (_, _prompt, data) => {
        const { tasks } = data as { tasks: { method?: string }[] };
        assert.ok(tasks.every(task => !task.method));
        return fresh;
      });
      assert.match(result, /全問正解/);
      assert.equal(onlyModel(run.get('practice')!).records.length, 2);
      assert.equal(await practice(env, run, tomorrow, async () => assert.fail()), '');
    });
  });
}

test('pausing during the first practice evaluation prevents applying its result even after a resume', async t => {
  const { env, tomorrow, poor } = await promoted(t);
  await assert.rejects(withControl(env, run => practice(env, run, tomorrow, async () => {
    setPaused(env, true);
    setPaused(env, false);
    return poor;
  })), GrowthPaused);
  assert.ok(studyHint(env, '訂正', tomorrow));
});

test('neither practice withdrawal nor replacement overwrites a changed snapshot', async t => {
  for (const changedAt of [1, 2]) {
    const { env, tomorrow, poor, fresh } = await promoted(t);
    await withControl(env, async run => {
      const newer = JSON.stringify({ ...JSON.parse(run.get('practice')!), day: day(tomorrow) });
      let calls = 0;
      const result = await practice(env, run, tomorrow, async () => {
        if (++calls === changedAt) run.set('practice', newer);
        return calls === 1 ? poor : fresh;
      });
      assert.equal(result, '');
      assert.equal(calls, changedAt);
      assert.equal(run.get('practice'), newer);
    });
  }
});
