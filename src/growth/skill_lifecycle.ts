import { createHash, randomUUID } from 'node:crypto';
import { previewSchema, replay, sensitive, skillStates, type Experience, type Proposal, type Skill } from './skills.js';
import { canonicalTriggers, maxTriggers, normalize } from './triggers.js';
import type { Evaluation, Profile, ProfileReport, SkillMirror } from './profile_store.js';

export function report(profile: Profile, status: ProfileReport['status'], goal: string, score?: Evaluation) {
  profile.reports.push({ at: Date.now(), goal, status, score });
}

// Match the file keys recorded by usedFunction without hashing them on every profile read.
const discordFunctions = new Map(['reaction', 'edit'].map(step => [
  step, ['ts', 'js', 'mjs'].map(ext => createHash('sha256').update(`functions/${step}.${ext}`).digest('hex')),
]));

// A simulated request can validate the implementation but cannot overturn a failed live call.
function failedDiscordStep(event: Experience, steps: Proposal['steps']) {
  return steps.some(step => discordFunctions.get(step)?.some(key => event.functions?.[key] === 'failed'));
}

// A delayed failure invalidates the source even if the user has archived
// the procedure since it was adopted. Keep the event for a fresh review.
export function withdrawFailedSteps(p: Profile, events: Experience[] = p.events) {
  if (!p.skills.length && !p.archive?.length) return false;
  const actions = new Map<string, Skill>();
  for (const skill of [...p.skills, ...(p.archive ?? [])]) {
    if (skill.steps.some(step => discordFunctions.has(step))) actions.set(skill.source, skill);
  }
  if (!actions.size) return false;
  let changed = false;
  for (const event of events) {
    if (!event.functions) continue;
    const skill = actions.get(event.id);
    if (!skill || !failedDiscordStep(event, skill.steps)) continue;
    reopen(p, event);
    if (p.archive) p.archive = p.archive.filter(item => item !== skill);
    changed = true;
  }
  return changed;
}

export function applyReview(p: Profile, batch: Experience[], proposal: Proposal | null) {
  if (!proposal) {
    const latest = new Map(p.events.map(e => [e.id, e]));
    for (const event of batch) {
      if (event.reviewed) continue;
      const current = latest.get(event.id);
      if (current && JSON.stringify(current) === JSON.stringify(event)) current.reviewed = true;
    }
    report(p, '変更なし', '新しい手順を裏付ける経験が不足しています');
    return 'unchanged';
  }

  const source = batch.find(e => e.id === proposal.source && !e.reviewed);
  if (!source || proposal.triggers.some(sensitive)) throw new Error('Invalid evidence');
  const current = p.events.find(e => e.id === source.id);
  if (!current || JSON.stringify(current) !== JSON.stringify(source)) return 'stale';
  if (failedDiscordStep(current, proposal.steps)) {
    current.reviewed = true;
    report(p, '検証失敗', '対象の Discord 操作に失敗したため、成功例として採用しませんでした。');
    return 'unchanged';
  }
  const now = Date.now();
  const skill = { ...proposal, example: current.question, created: now, adopted: now, lastUsed: 0, confidence: 0.5 };
  const key = fingerprint(skill);
  const duplicate = wasRejected(p, skill) || [...p.skills, ...(p.archive ?? [])].some(s =>
    s.source === skill.source || fingerprint(s) === key);
  const score = replay(p.skills, skill);
  current.reviewed = true;
  if (!score.passed || duplicate) {
    report(p, '検証失敗', duplicate ? '習得済み・保管済み・取り消し済み' : skill.goal, score);
    return 'unchanged';
  }
  p.skills.push(skill);
  report(p, '採用', skill.goal, score);
  return 'adopted';
}

function skillKey(s: Skill, triggers: string[]) {
  const data = [triggers, normalize(s.lesson), s.steps, ...(s.descriptions ?? [])];
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

export function fingerprint(s: Skill) {
  return skillKey(s, canonicalTriggers(s.triggers));
}

// Previous profiles kept only the digest of a sorted list, including repeats.
// With up to four terms there are at most six lists for a given set.
function* storedLists(terms: string[], slots = maxTriggers): Generator<string[]> {
  if (!terms.length) { yield []; return; }
  const [first, ...rest] = terms;
  for (let n = 1; n <= slots - rest.length; n++) {
    const prefix = Array<string>(n).fill(first);
    for (const suffix of storedLists(rest, slots - n)) yield [...prefix, ...suffix];
  }
}

export function wasRejected(p: Profile, skill: Skill) {
  if (!p.rejected?.length) return false;
  for (const terms of storedLists(canonicalTriggers(skill.triggers))) {
    if (p.rejected.includes(skillKey(skill, terms))) return true;
  }
  return false;
}

// Age alone triggers automatic replay. Corrections and poor ratings still
// suspend a procedure until a new validated version supersedes it.
export function renew(p: Profile) {
  let changed = false;
  const states = skillStates(p.skills);
  for (const skill of p.skills) {
    if (states.get(skill) !== '期限切れ') continue;
    const candidate = { ...skill, confirmed: Date.now() };
    const score = replay(p.skills.filter(s => s !== skill), candidate);
    if (score.passed) {
      skill.confirmed = candidate.confirmed;
      report(p, '採用', '自動再検証　' + skill.goal, score);
    } else {
      skill.disputed = true;
      report(p, '検証失敗', skill.goal, score);
    }
    changed = true;
  }
  return changed;
}

// A late answer, failure or changed rating can invalidate the evidence used
// for an automatically adopted procedure. Let reflection reconsider it.
export function reopen(p: Profile, event: Experience) {
  event.reviewed = false;
  delete event.instruction;
  const index = p.skills.findIndex(s => s.source === event.id);
  if (index === -1) return false;
  p.skills.splice(index, 1);
  return true;
}

export function poorlyRated(skill: Skill, events: Experience[], initial = 0.5) {
  const ratings = events.filter(event => event.used?.length === 1 && event.used[0] === skill.source &&
    event.feedback && event.at >= (skill.confirmed ?? 0));
  const bad = ratings.filter(event => event.feedback === 'down').length;
  skill.confidence = ratings.length ? (ratings.length - bad + 1) / (ratings.length + 2) : initial;
  return bad >= 2 && skill.confidence < 0.5;
}

export function rollback(p: Profile, reason: '低評価で復元' | '手動復元') {
  const removed = p.skills.pop();
  if (!removed) return;
  // Revisions are append-only. Do not re-learn a rolled-back procedure.
  (p.rejected ??= []).push(fingerprint(removed));
  p.session = randomUUID();
  report(p, reason, removed.goal);
}

export function validateProcedures(data: SkillMirror) {
  if (!Array.isArray(data?.skills) || (data.archive !== undefined && !Array.isArray(data.archive)) ||
      (data.rejected !== undefined && (!Array.isArray(data.rejected) || data.rejected.some(key => typeof key !== 'string')))) {
    throw new TypeError('Invalid growth procedures');
  }
  for (const skill of [...data.skills, ...(data.archive ?? [])]) {
    if (!skill || typeof skill !== 'object') throw new TypeError('Invalid growth procedure');
    const { source, goal, lesson, triggers, steps, descriptions } = skill;
    if (!previewSchema.safeParse({ source, goal, lesson, triggers, steps, descriptions }).success ||
        typeof skill.example !== 'string' || !Number.isFinite(skill.created)) {
      throw new TypeError('Invalid growth procedure');
    }
  }
}

export function restoreMirror(backup: SkillMirror): Profile {
  validateProcedures(backup);
  const profile: Profile = { session: randomUUID(), events: [], reports: [], skills: [],
    archive: backup.archive, rejected: backup.rejected };
  for (const skill of backup.skills) {
    if (!skill.disputed) {
      skill.confirmed = Date.now();
      if (!replay(profile.skills, skill).passed) skill.disputed = true;
    }
    profile.skills.push(skill);
  }
  return profile;
}

export function changeArchive(p: Profile, action: string, id?: string) {
  const s = [...p.skills, ...(p.archive ?? [])].find(skill => skill.source === id);
  if (!s) return '対象の手順IDを確認してください。';
  if (action === 'restore' && p.archive?.includes(s)) {
    const restored = { ...s, adopted: Date.now(), confirmed: Date.now(), disputed: false, confidence: 0.5 };
    if (!replay(p.skills, restored).passed) return '復元できません。再現テストを確認してください。';
    p.archive = p.archive.filter(item => item !== s);
    p.skills.push(restored);
  } else if (action === 'archive' && p.skills.includes(s)) {
    p.skills = p.skills.filter(x => x !== s);
    (p.archive ??= []).push(s);
  } else return 'この手順には指定の操作ができません。';
  p.session = randomUUID();
}
