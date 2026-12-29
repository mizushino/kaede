import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { localPlan } from '../src/growth/local_plan.js';
import { GrowthChannels, GrowthStore } from '../src/growth/store.js';
import type { Planner } from '../src/growth/skills.js';

function testDirectory(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-cross-channel-'));
  const original = process.env;
  process.env = { ...original, CONFIG_DIR: dir, WORKSPACE_DIR: dir, GROWTH_ENABLED: '1', GROWTH_REFLECT_WITH_AI: '1',
    GROWTH_CHAT_URL: 'https://test.invalid', GROWTH_MODEL: 'test' };
  t.after(() => {
    process.env = original;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function fixture(t: TestContext, planner: Planner = async () => null) {
  const dir = testDirectory(t);
  const open = (bot = '1') => new GrowthChannels(dir, bot, planner);
  const channels = open();
  const a = channels.forChannel('10');
  const b = channels.forChannel('20');
  return { dir, open, a, b, channels };
}

test('manual reflection shares verified procedures across users of one bot without importing the source profile', async t => {
  const { dir, open, a, b } = fixture(t, async () => ({
    source: '123456789', goal: '計算', triggers: ['合計'], steps: ['sum'], lesson: '合計を計算する',
  }));
  const teacher = '876543210123456789';
  a.record(teacher, '123456789', '合計を教えて（元の質問）');
  a.reply(teacher, '123456789', '88', '元の回答');
  const recall = (id: string) => b.record('5', id, '合計 2 4')!.hints;
  assert.deepEqual(recall('90'), []);
  await a.reflect(teacher);
  const hints = recall('91');
  assert.deepEqual(hints.map(h => h.results), [['合計=6']]);
  assert.doesNotMatch(JSON.stringify(hints), /元の|123456789|876543210/);
  const profile = fs.readFileSync(path.join(dir, 'memory/1/20/5.json'), 'utf8');
  assert.doesNotMatch(profile, /元の|123456789|876543210|合計を計算する/);
  assert.ok(!profile.includes(a.session(teacher)!));
  assert.match(b.status('5'), /習得 0/);
  assert.doesNotMatch(b.memory('5'), /合計を計算する/);
  assert.deepEqual(open('9').forChannel('20').record('5', '92', '合計 2 4')!.hints, []);
  a.memory(teacher, 'archive', '123456789');
  assert.deepEqual(recall('94'), []);
  a.memory(teacher, 'restore', '123456789');
  assert.deepEqual(recall('95'), hints);
  a.rollback(teacher);
  assert.deepEqual(recall('96'), []);
});

test('a fresh bot discovers legacy procedures without a guild cache and keeps quoted answers private', async t => {
  const dir = testDirectory(t);
  // Older local reflections used the original teaching message as the lesson.
  const legacy = new GrowthStore(dir, '1', '10', async events => localPlan(events));
  legacy.record('2', '101', '今後は天気を箇条書きで');
  legacy.reply('2', '101', '102', '元の返答');
  await legacy.reflect('2');
  legacy.record('2', '103', '資料を整理して');
  legacy.reply('2', '103', '104', '元の資料の内容');
  legacy.feedback('2', '104', 'up');
  await legacy.reflect('2');
  assert.match(legacy.memory('2'), /元の資料の内容/);

  const restarted = new GrowthChannels(dir, '1', async () => null).forChannel('30');
  const hints = restarted.record('6', '105', '明日の天気')!.hints;
  assert.equal(hints.length, 1);
  assert.match(JSON.stringify(hints), /箇条書き/);
  assert.doesNotMatch(JSON.stringify(hints), /今後は|元の/);
  assert.deepEqual(restarted.record('6', '106', '資料')!.hints, []);
});

test('nightly reflection makes a voice procedure available to other users without transferring the transcript', async t => {
  const { a, b, channels } = fixture(t, async () => ({
    source: '101', goal: '献立', lesson: '献立は候補を表形式で比較する', triggers: ['献立'], steps: ['compare'],
  }));
  const turn = a.record('2', '101', '献立の相談（元の質問）', undefined, 'voice')!;
  turn.clarification!('元の聞き返し', '元の補足');
  a.reply('2', '101', '102', '元の答え');
  assert.equal((await channels.nightly()).failed, 0);
  const hints = b.record('5', '103', '明日の献立は？')!.hints;
  assert.equal(hints.length, 1);
  assert.match(JSON.stringify(hints), /表形式|比較表/);
  assert.doesNotMatch(JSON.stringify(hints), /元の/);
  assert.deepEqual(b.voiceHistory('5'), []);
  assert.deepEqual(a.voiceHistory('5'), []);
  assert.equal(a.voiceHistory('2')[0].turns.length, 4);
  assert.equal(a.record('5', '104', '献立')!.hints.length, 1);
  a.forget('2');
  assert.deepEqual(a.record('5', '105', '献立')!.hints, []);
  assert.deepEqual(b.record('5', '106', '献立')!.hints, []);
});
