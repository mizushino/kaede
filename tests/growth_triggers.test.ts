import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { explicitPlan, localPlan } from '../src/growth/local_plan.js';
import type { Profile } from '../src/growth/profile_store.js';
import { applyReview, changeArchive, fingerprint, restoreMirror, rollback } from '../src/growth/skill_lifecycle.js';
import { SkillSharing } from '../src/growth/skill_sharing.js';
import { previewSchema, recall, replay, skillStates, type Experience, type Skill } from '../src/growth/skills.js';

const event = (id: string, question: string): Experience => ({ id, question, at: Date.now() });
const profile = (...events: Experience[]): Profile => ({ session: 'test', skills: [], reports: [], events });
const proposal = (source: string, triggers: string[]) => previewSchema.parse({
  source, triggers, goal: '計算', lesson: '合計を示す', steps: ['sum'],
});

test('mirrors and sharing validate stored procedure metadata before using or renewing it', () => {
  const p = profile(event('1', 'sum 2 4'));
  assert.equal(applyReview(p, p.events, proposal('1', ['sum'])), 'adopted');
  const [skill] = p.skills;
  const index = new Map<string, Skill[]>();
  const sharing = new SkillSharing('10', index);
  for (const confidence of [0, 1]) {
    sharing.update('1', { ...p, skills: [{ ...skill, adopted: undefined, confidence }] });
    assert.equal(index.size, 1);
  }
  for (const patch of [
    { confirmed: 'invalid' }, { confirmed: null }, { adopted: 0.5 }, { created: -1 },
    { lastUsed: 8_640_000_000_000_001 }, { lastUsed: undefined }, { disputed: 0 },
    { confidence: -0.1 }, { confidence: 1.1 }, { confidence: '1' }, { confidence: undefined },
    { descriptions: [] },
  ]) {
    const broken = { ...skill, ...patch } as Skill;
    assert.throws(() => restoreMirror({ skills: [broken] }), /Invalid growth procedure/);
    assert.throws(() => restoreMirror({ skills: [], archive: [broken] }), /Invalid growth procedure/);
    sharing.update('1', { ...p, skills: [broken] });
    assert.equal(index.size, 0);
  }
});

test('active, archived and rolled-back lessons use the same normalized set of triggers', () => {
  const p = profile(event('1', 'sum 2 4'));
  assert.equal(applyReview(p, p.events, proposal('1', ['sum'])), 'adopted');
  const skill = p.skills[0];
  const equivalent = { ...skill, triggers: ['ＳＵＭ', 'Sum'] };
  assert.equal(skillStates([skill, equivalent]).get(skill), '新版に置換');
  assert.equal(fingerprint(skill), fingerprint(equivalent));
  for (const id of ['2', '3', '4']) {
    const source = event(id, 'SUM 2 3');
    p.events.push(source);
    if (id === '3') assert.equal(changeArchive(p, 'archive', '1'), undefined);
    if (id === '4') {
      assert.equal(changeArchive(p, 'restore', '1'), undefined);
      rollback(p, '手動復元');
    }
    assert.equal(applyReview(p, [source], proposal(id, equivalent.triggers)), 'unchanged');
  }
  const fresh = event('5', 'sum 1 4');
  p.events.push(fresh);
  assert.equal(applyReview(p, [fresh], { ...proposal('5', ['sum']), lesson: '途中式も示す' }), 'adopted');
});

test('legacy rollback hashes with repeated triggers reject new local and shared copies', () => {
  const p = profile(event('1', 'sum 1 2'));
  const draft = proposal('1', ['total', 'ＳＵＭ']);
  assert.equal(applyReview(p, p.events, draft), 'adopted');
  const index = new Map<string, Skill[]>();
  new SkillSharing('10', index).update('1', p);
  const shared = new SkillSharing('20', index);
  for (const terms of [
    ['sum', 'total'], ['sum', 'sum', 'total'], ['sum', 'total', 'total'],
    ['sum', 'sum', 'sum', 'total'], ['sum', 'sum', 'total', 'total'], ['sum', 'total', 'total', 'total'],
  ]) {
    const receiver = profile(event('2', 'sum 1 3'));
    assert.equal(shared.matching(receiver, '2', 'sum 1 3').length, 1);
    // This is the pre-deduplication on-disk format.
    receiver.rejected = [createHash('sha256').update(JSON.stringify([terms, draft.lesson, draft.steps])).digest('hex')];
    assert.deepEqual(shared.matching(receiver, '2', 'sum 1 3'), []);
    assert.equal(applyReview(receiver, receiver.events, { ...draft, source: '2' }), 'unchanged');
  }
});

test('English keywords respect word boundaries in planning, replay, recall and sharing', () => {
  for (const [word, other] of [['sum', 'summary'], ['mean', 'meaning']] as const) {
    const question = '今後は' + word + 'を短く';
    const p = profile(event('1', question));
    const plan = explicitPlan(p.events[0])!;
    assert.ok(plan.steps.includes(word));
    assert.ok(!localPlan([event('2', '今後は' + other + 'を短く')])!.steps.includes(word));
    assert.equal(applyReview(p, p.events, plan), 'adopted');
    const index = new Map<string, Skill[]>();
    new SkillSharing('10', index).update('1', p);
    const shared = new SkillSharing('20', index);
    for (const input of [other, 're' + word, word + '2', word + '_id']) {
      assert.deepEqual(recall(p.skills, input), []);
      assert.deepEqual(shared.matching(profile(), '2', input), []);
      assert.equal(replay([], { ...p.skills[0], example: input }).passed, false);
    }
    for (const input of [word + ' 3 6', '(' + word.toUpperCase() + ')', 'この' + word + 'を計算']) {
      assert.equal(recall(p.skills, input).length, 1);
      assert.equal(shared.matching(profile(), '2', input).length, 1);
    }
  }
});

test('only legacy examples depending on partial English matches stop participating in replay', () => {
  const old: Skill = {
    ...proposal('1', ['sum']), example: 'provide a summary', created: Date.now(), confidence: 0.5, lastUsed: 0,
  };
  const candidate: Skill = {
    ...old, source: '2', example: '明日の天気を調べて', triggers: ['天気'], steps: ['rain'], lesson: '降水確率を確認',
  };
  assert.deepEqual(recall([old], 'sum 1 2'), []);
  assert.ok(replay([old], candidate).passed);
  assert.deepEqual(recall([candidate], '週末の天気予報'), [candidate]);
  const mixed = { ...old, example: '合計のsummary', triggers: ['sum', '合計'] };
  assert.deepEqual(recall([mixed], 'ＳＵＭ 2 4'), [mixed]);
  const shared = { ...old, example: '' };
  assert.deepEqual(recall([shared], 'sum 2 4'), [shared]);
});

test('mirror recovery retains legitimate English procedures without the original experience records', () => {
  const old: Skill = {
    ...proposal('1', ['sum']), example: 'provide a summary', created: Date.now(), confidence: 0.5, lastUsed: 0,
  };
  const valid: Skill = {
    ...old, source: '2', example: 'ＭＥＡＮ 2 6', triggers: ['mean'], lesson: '平均を示す', steps: ['mean'],
  };
  const recovered = restoreMirror({ skills: [old, valid] });
  assert.deepEqual(recovered.events, []);
  assert.equal(recovered.skills.length, 2);
  assert.deepEqual(recall(recovered.skills, 'sum 2 4'), []);
  assert.deepEqual(recall(recovered.skills, 'mean 2 4'), [valid]);
  const index = new Map<string, Skill[]>();
  new SkillSharing('10', index).update('1', recovered);
  assert.equal(index.size, 0);
});
