import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { BudgetExceeded, withControl } from '../src/core/growth/control.js';
import { askModel } from '../src/core/growth/model.js';

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { CONFIG_DIR: dir, GROWTH_CHAT_URL: 'https://test.invalid', GROWTH_MODEL: 'mock' };
}

test('retry 503 once, persist all calls and shared daily limits across sessions', async t => {
  const env = { ...fixture(t), GROWTH_MAX_AI_CALLS: '2', GROWTH_MAX_EXPERIMENTS: '1' };
  let n = 0;
  t.mock.method(globalThis, 'fetch', async () => ++n === 1 ? new Response(null, { status: 503 }) :
    Response.json({ choices: [{ message: { content: 'null' } }] }));
  const work = () => withControl(env, async run => {
    run.charge({ experiments: 1 });
    return askModel(env, 'test', {});
  });
  assert.equal(await work(), null);
  await assert.rejects(work(), /experiments/);
  await assert.rejects(withControl(env, () => askModel(env, 'retry', {})), /calls/);
  assert.equal(n, 2);
});

test('zero time, bytes or commit allowance stops work before spending', async t => {
  const env = fixture(t);
  const request = t.mock.method(globalThis, 'fetch', async () => assert.fail());
  for (const key of ['GROWTH_MAX_INPUT_BYTES', 'GROWTH_MAX_RUNTIME_MINUTES']) {
    await assert.rejects(withControl({ ...env, [key]: '0' }, () => askModel(env, 'test', {})), BudgetExceeded);
  }
  assert.equal(request.mock.callCount(), 0);
  await assert.rejects(withControl({ ...env, GROWTH_MAX_COMMITS_PER_DAY: '0' }, async run => run.charge({ commits: 1 })), /commits/);
});

import { isPaused, setPaused, GrowthPaused } from '../src/core/growth/stop.js';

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
