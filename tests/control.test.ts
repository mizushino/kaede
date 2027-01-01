import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { BudgetExceeded, withControl } from '../src/growth/control.js';
import { askModel } from '../src/growth/model.js';
import { previouslyFailed, remember, week, weeklyGoal } from '../src/growth/strategy.js';

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { CONFIG_DIR: dir, GROWTH_CHAT_URL: 'https://test.invalid', GROWTH_MODEL: 'mock' };
}

test('rollback blocks outlive the 200 entry history', async t => {
  const env = fixture(t);
  await withControl(env, async run => {
    remember('old', 'prior', 'owner', 'reverted');
  });
  await withControl(env, async run => {
    assert.equal(previouslyFailed('new', 'prior', 'corrected-test'), true);
    remember('next', 'recent', 'owner', 'reverted');
    remember('next', 'retry', 'owner', 'invalid');
    run.db.exec('BEGIN');
    for (let i = 0; i < 200; i++) remember('base', 'trial-' + i, 'owner', 'passed');
    run.db.exec('COMMIT');
    assert.equal(run.db.prepare('SELECT count(*) AS n FROM attempts').get()?.n, 200);
  });
  await withControl(env, async () => {
    assert.equal(previouslyFailed('other', 'prior', 'new-test'), true);
    assert.equal(previouslyFailed('other', 'recent', 'new-test'), true);
    assert.equal(previouslyFailed('next', 'retry'), false);
  });
});

test('retries count as calls but an HTTP failure never reserves output or cost', async t => {
  const env = { ...fixture(t), GROWTH_MAX_EXPERIMENTS: '1',
    GROWTH_INPUT_USD_PER_MILLION: '1', GROWTH_OUTPUT_USD_PER_MILLION: '2' };
  let n = 0;
  t.mock.method(globalThis, 'fetch', async () => ++n === 1 ? new Response(null, { status: 503 }) :
    Response.json({ choices: [{ message: { content: 'null' } }] }));
  const work = () => withControl(env, async run => {
    run.charge({ experiments: 1 });
    return askModel(env, 'test', {});
  });
  assert.equal(await work(), null);
  await assert.rejects(work(), /experiments/);
  await withControl(env, async run => {
    await askModel(env, 'retry', {});
    const usage = Object.fromEntries(run.db.prepare('SELECT kind,n FROM usage').all().map(row => [row.kind, row.n]));
    assert.equal(usage.calls, 3);
    assert.equal(usage.metered, 2);
    assert.equal(usage.estimated, 2);
    assert.equal(usage.input, 7);
    assert.equal(usage.output, 4);
    assert.equal(usage.micros, 15);
    assert.match(costs(env, run), /トークン未計測 1回/);
  });
  assert.equal(n, 3);
});

test('zero time or commit allowance stops work before spending', async t => {
  const env = fixture(t);
  const request = t.mock.method(globalThis, 'fetch', async () => assert.fail());
  await assert.rejects(withControl({ ...env, GROWTH_MAX_RUNTIME_MINUTES: '0' }, () => askModel(env, 'test', {})), BudgetExceeded);
  assert.equal(request.mock.callCount(), 0);
  await assert.rejects(withControl({ ...env, GROWTH_MAX_COMMITS_PER_DAY: '0' }, async run => run.charge({ commits: 1 })), /commits/);
});

test('weekly focus responds to actual performance, persists, reviews, and honors owner priority', async t => {
  const env = fixture(t);
  const recent = { completed: 20, success: 20, up: 8, down: 0, corrected: 8, last: 0 };
  const now = Date.now();
  await withControl(env, async run => {
    assert.equal(weeklyGoal(run, env, recent, now).task, 'accuracy');
  });
  await withControl(env, async run => {
    const changed = { ...recent, corrected: 0, success: 15 };
    assert.equal(weeklyGoal(run, env, changed, now + 1).task, 'accuracy');
    const next = weeklyGoal(run, env, changed, now + week);
    assert.equal(next.task, 'reliability');
    assert.match(next.report, /40% → 0% 改善/);
    const manual = weeklyGoal(run, { ...env, GROWTH_OBJECTIVES: 'private-owner-goal' }, changed, now + week);
    assert.equal(manual.task, 'owner');
    assert.doesNotMatch(JSON.stringify(manual) + run.get('goal'), /private-owner-goal/);
  });
});

import { isPaused, setPaused, GrowthPaused } from '../src/growth/stop.js';
import { diagnosis } from '../src/growth/health.js';
import { reviewProposal } from '../src/growth/review.js';

test('a durable emergency stop aborts active requests and invalidates old work after resume', async t => {
  const env = fixture(t);
  const ready = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    signal = init.signal!;
    ready.resolve();
    return new Promise(() => {});
  });
  const running = withControl(env, () => askModel(env, 'test', {}));
  await ready.promise;
  setPaused(env, true);
  assert.equal(signal?.aborted, true);
  assert.equal(isPaused(env), true);
  await assert.rejects(withControl(env, async () => assert.fail()), GrowthPaused);
  setPaused(env, false);
  await assert.rejects(running, GrowthPaused);
  assert.equal(isPaused(env), false);
});

test('health checks work while paused and do not disclose local paths or credentials', async t => {
  const env = { ...fixture(t), GROWTH_ENABLED: '1', GROWTH_API_KEY: 'private-key' };
  setPaused(env, true);
  const text = await diagnosis(env);
  assert.match(text, /停止中/);
  assert.match(text, /本日残り 実験 6件・コミット 3件/);
  assert.doesNotMatch(text, /private-key|kaede-budget|残り AI|トークン/);
});

test('the static screen rejects dangerous proposals and tests before any execution', () => {
  for (const code of ['fetch(url)', 'process.env.TEST', 'require("os")', 'import("node:net")', 'eval(input)']) {
    assert.throws(() => reviewProposal('functions/example.ts', code), /Invalid/);
    assert.throws(() => reviewProposal('guide.md', 'guide', code), /Invalid/);
  }
  for (const file of ['package.json', '.claude/settings.json', '.github/workflows/check.yml', 'tests/known.ts', 'safety.md']) {
    assert.throws(() => reviewProposal(file, '{}'));
  }
});

import { backupControl, recoverControl } from '../src/growth/backup.js';
import { databasePath } from '../src/growth/control.js';
import { startMeter } from '../src/growth/meter.js';
import { costs, monthly } from '../src/growth/report.js';

test('provider counts and optional prices are reported without restricting AI calls or input volume', async t => {
  const env = { ...fixture(t), GROWTH_INPUT_USD_PER_MILLION:'1', GROWTH_OUTPUT_USD_PER_MILLION:'2' };
  const request = t.mock.method(globalThis,'fetch',async () => Response.json({
    choices:[{message:{content:'null'}}], usage:{prompt_tokens:100,completion_tokens:10},
  }));
  await withControl(env,async run => {
    for (let i = 0; i < 55; i++) await askModel(env, 'a'.repeat(40_000), {});
    assert.match(costs(env, run), /AI 55回.*入力 5500・出力 550.*0.006600/);
  });
  assert.equal(request.mock.callCount(), 55);
});

test('large responses without provider counts are returned in full and measured by byte length', async t => {
  const env = fixture(t);
  const text = 'abc'.repeat(5000);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: JSON.stringify(text) } }] }));
  assert.equal(await withControl(env, () => askModel(env, 'x', {})), text);
  await withControl(env, async run => assert.match(costs(env, run), /入力 2・出力 7501.*単価未設定/));
});

test('monthly fees use each call’s rates and keep unpriced and unmetered calls separate', async t => {
  const env = fixture(t);
  const priced = { ...env, GROWTH_INPUT_USD_PER_MILLION: '1', GROWTH_OUTPUT_USD_PER_MILLION: '2' };
  const changed = { ...env, GROWTH_INPUT_USD_PER_MILLION: '3', GROWTH_OUTPUT_USD_PER_MILLION: '4' };
  const record = (settings: NodeJS.ProcessEnv) => {
    const meter = startMeter(settings, 10);
    meter.usage(100, 10);
    meter.settle();
  };
  await withControl(env, async () => record(env));
  assert.match(monthly(priced), /単価未設定 1回/);
  assert.doesNotMatch(monthly(priced), /推定 \$/);

  await withControl(priced, async () => record(priced));
  assert.match(monthly(env), /推定 \$0\.000120（算定分の小計）.*単価未設定 1回/);
  await withControl(changed, async () => {
    record(changed);
    startMeter(changed, 10).settle();
  });
  const report = monthly(env);
  assert.match(report, /AI 4回.*入力 300・出力 30.*推定 \$0\.000460（算定分の小計）/);
  assert.match(report, /単価未設定 1回.*トークン未計測 1回/);
  assert.doesNotMatch(report, /旧記録/);
  assert.equal(monthly(priced), report);
});

test('an explicit zero rate remains a known cost after removing the price settings', async t => {
  const env = fixture(t);
  const free = { ...env, GROWTH_INPUT_USD_PER_MILLION: '0', GROWTH_OUTPUT_USD_PER_MILLION: '0' };
  await withControl(free, async () => {
    const meter = startMeter(free, 12);
    meter.response('abcd');
    meter.settle();
  });
  const report = monthly(env);
  assert.match(report, /入力 6・出力 2.*推計 1回.*推定 \$0\.000000/);
  assert.doesNotMatch(report, /単価未設定|未算定|小計|旧記録/);
});

test('legacy totals preserve recorded fees without guessing how many calls were priced', async t => {
  const env = fixture(t);
  const priced = { ...env, GROWTH_INPUT_USD_PER_MILLION: '1', GROWTH_OUTPUT_USD_PER_MILLION: '2' };
  await withControl(env, async run => {
    run.adjust('2024-01-01', { calls: 1, input: 100, output: 10, metered: 1, micros: 0 });
    run.adjust('2024-02-01', { calls: 2, input: 200, output: 20, metered: 2, micros: 120 });
    run.adjust('2024-02-01', { calls: 1, input: 100, output: 10, metered: 1, unpriced: 1 });
    run.adjust('2024-02-02', { calls: 1, input: 100, output: 10, metered: 1, priced: 1, micros: 120 });
  });
  const unknown = monthly(priced, '2024-01');
  assert.match(unknown, /旧記録の単価設定不明 1回/);
  assert.doesNotMatch(unknown, /推定 \$|単価未設定/);
  const mixed = monthly(env, '2024-02');
  assert.match(mixed, /推定 \$0\.000240（算定分の小計）.*単価未設定 1回.*旧記録の単価設定不明 2回/);
  assert.doesNotMatch(mixed, /トークン未計測/);
});

for (const damage of ['empty', 'missing']) {
  test('a snapshot prevents control database reinitialization when the file is ' + damage, async t => {
    const env = fixture(t);
    const file = databasePath(env);
    await withControl(env, async run => {
      run.set('goal', 'original');
      backupControl(env, run);
    });
    const snapshot = fs.readFileSync(file + '.backup');
    if (damage === 'empty') fs.truncateSync(file);
    else fs.unlinkSync(file);
    await assert.rejects(withControl(env, async run => backupControl(env, run)), /recover-db/);
    setPaused(env, true);
    assert.throws(() => monthly(env), /recover-db/);
    assert.match(await diagnosis(env), /recover-db/);
    assert.equal(fs.statSync(file, { throwIfNoEntry: false })?.size, damage === 'empty' ? 0 : undefined);
    assert.deepEqual(fs.readFileSync(file + '.backup'), snapshot);
    recoverControl(env);
    const damaged = fs.readdirSync(path.dirname(file)).filter(f => f.startsWith('local.sqlite.damaged-'));
    assert.equal(damaged.length, damage === 'empty' ? 1 : 0);
    setPaused(env, false);
    await withControl(env, async run => assert.equal(run.get('goal'), 'original'));
  });
}

test('recovery while stopped freezes only experiments and commits for the rest of the day', async t => {
  const env = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: 'null' } }] }));
  await withControl(env,async run => {
    run.set('goal','keep');
    backupControl(env,run);
  });
  assert.throws(() => recoverControl(env),/停止/);
  setPaused(env,true);
  assert.throws(() => recoverControl(env),/正常/);
  fs.writeFileSync(databasePath(env),'broken database');
  recoverControl(env);
  setPaused(env,false);
  await withControl(env,async run => {
    assert.equal(run.get('goal'),'keep');
    assert.throws(() => run.charge({ experiments: 1 }), BudgetExceeded);
    assert.throws(() => run.charge({ commits: 1 }), BudgetExceeded);
    assert.equal(await askModel(env, 'test', {}), null);
    assert.match(await diagnosis(env), /復旧当日は実験とコミットを停止中/);
  });
});
