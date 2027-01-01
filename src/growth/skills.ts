import { sensitive, unsafeLesson } from './review.js';
import { operations, operationKey, description } from './materials.js';
import { canonicalTriggers, maxTriggers, normalize, onlyPartialWordMatch, triggerPositions } from './triggers.js';
import type { Evidence } from './model.js';
import { z } from 'zod';

export { normalize, sensitive, operations };

// The learner can compose these operations. It never supplies code, paths,
// regular expressions, permissions or the expected answers to the replay tests.
const shortText = z.string().trim().min(1).max(160).refine(s => !sensitive(s));
export const proposalSchema = z.strictObject({
  source: z.string().regex(/^\d+$/),
  goal: shortText,
  lesson: shortText,
  triggers: z.array(z.string().trim().min(1).max(40).refine(t => t.length >= 2 || t === '傘')).min(1).max(maxTriggers),
  steps: z.array(operationKey).max(5),
});
// A proposal from an AI must first pass proposalSchema. Only the local
// planner can attach the exact step wording stored with the procedure.
export const previewSchema = proposalSchema.extend({
  descriptions: z.array(description).max(5).optional(),
}).refine(p => !p.descriptions || p.descriptions.length === p.steps.length);
export type Proposal = z.infer<typeof previewSchema>;

// Stored procedures can have legacy fields. Keep the planner's schema strict.
const timestamp = z.int().min(0).max(8_640_000_000_000_000); // JavaScript Date range, in milliseconds
export const storedSkillSchema = previewSchema.safeExtend({
  example: z.string(),
  created: timestamp,
  adopted: timestamp.optional(),
  confirmed: timestamp.optional(),
  disputed: z.boolean().optional(),
  lastUsed: timestamp,
  confidence: z.number().min(0).max(1),
}).strip();
export type Skill = z.infer<typeof storedSkillSchema>;
export type Experience = {
  id: string;
  at: number;
  question: string;
  kind?: 'voice';
  // Intermediate replies and clarifications, between question and answer.
  voiceContext?: { role: 'user' | 'assistant'; text: string; replyId?: string }[];
  replyId?: string;
  additionalReplyIds?: string[];
  // One ID per logical send (one line of answer), excluding split fragments.
  answerIds?: string[];
  chunkFeedback?: { replyId: string; value: 'up' | 'down' }[];
  answer?: string;
  replyAt?: number;
  feedback?: 'up' | 'down';
  downAt?: number;
  failure?: 'tool' | 'provider';
  toolFailureAt?: number;
  providerFailureAt?: number;
  correction?: string;
  correctionAt?: number;
  used?: string[];
  withheld?: string;
  forecast?: number;
  reviewed?: boolean;
  instruction?: true;
  revision?: string;
  signalAt?: number; // Legacy profiles only recorded the last update across all signals.
  // One outcome per executed workspace function, keyed by the same digest as usage.
  functions?: Record<string, 'passed' | 'failed'>;
  pendingDelivery?: { source?: Evidence };
  counted?: { failure?: true; correction?: true; down?: true; suspendedDown?: ['source'] };
};

// Earlier voice requests used random 128-bit decimal keys without a tag.
// Discord message IDs are at most 20 decimal digits.
export function isVoiceExperience(event: Experience) {
  return event.kind === 'voice' || /^\d{21,39}$/.test(event.id);
}

// Strip delivery IDs before displaying the transcript or sending it for review.
export function voiceContext(event: Experience) {
  return (event.voiceContext ?? []).filter(turn => excerpt(turn.text)).map(({ role, text }) => ({ role, text }));
}

// Do not turn a repeated false arithmetic assertion into a personal fact.
// Only evaluate unambiguous standalone integer equalities, never user code.
function falseEquality(text: string) {
  const pairs = text.normalize('NFKC').matchAll(/(?<![\d.+*/=−-])(-?\d{1,6})\s*([+×*-])\s*(-?\d{1,6})\s*=\s*(-?\d{1,12})(?![\d.+*/=-])/g);
  for (const [,a,op,b,c] of pairs) {
    const answer = op === '+' ? Number(a)+Number(b) : op === '-' ? Number(a)-Number(b) : Number(a)*Number(b);
    if (answer !== Number(c)) return true;
  }
  return false;
}

export function excerpt(text: string): string {
  if (sensitive(text) || unsafeLesson(text)) return '';
  return text.replace(/<[@#][!&]?\d+>/g, '').replace(/\s+/g, ' ').trim();
}

const day = 86_400_000;

function topic(skill: Skill) {
  return JSON.stringify(canonicalTriggers(skill.triggers));
}

function validity(skill: Skill, now: number) {
  const text = [skill.goal, skill.lesson, ...skill.triggers, ...(skill.descriptions ?? [])].join(' ');
  if (unsafeLesson(text) || sensitive(text) || falseEquality(text)) return '安全上の理由で停止';
  if (onlyPartialWordMatch(skill.example, skill.triggers)) return '例題の英単語と検索語が一致しないため停止';
  if (skill.disputed) return '訂正または低評価で停止';
  const duration = /最新|今日|現在|時点|ニュース|天気|価格|料金|バージョン|current|latest/i.test(text) ? 7 : 90;
  const verified = skill.confirmed ?? skill.adopted ?? skill.created;
  if (!Number.isFinite(verified)) return '検証日時が不正なため停止';
  if (now < verified || now - verified >= duration*day) return '期限切れ';
  return '';
}

// Walk newest first once. Even a suspended replacement must keep an
// obsolete version out of replies until the replacement is rolled back.
export function skillStates(all: Skill[], now = Date.now()) {
  const seen = new Set<string>();
  const states = new Map<Skill, string>();
  for (let i = all.length - 1; i >= 0; i--) {
    const skill = all[i], key = topic(skill);
    states.set(skill, seen.has(key) ? '新版に置換' : validity(skill, now));
    seen.add(key);
  }
  return states;
}

export function usable(all: Skill[]) {
  const states = skillStates(all);
  return all.filter(s => !states.get(s));
}

export function recall(skills: Skill[], question: string): Skill[] {
  return match(usable(skills), question);
}

function match(skills: Skill[], question: string) {
  const locate = triggerPositions(question);
  return skills.map(skill => ({
    skill,
    match: Math.max(0, ...skill.triggers.map(t => locate(t) >= 0 ? t.length : 0)),
  })).filter(row => row.match)
    .sort((a, b) => b.match - a.match || b.skill.confidence - a.skill.confidence || b.skill.lastUsed - a.skill.lastUsed)
    .slice(0, 3).map(row => row.skill);
}

export function execute(skill: Proposal, question: string) {
  const steps = skill.descriptions ?? skill.steps.map(key => operations[key]);
  const results: string[] = [];
  // Only calculate on an explicit, unambiguous list. Avoid dates, units and thousands separators.
  const list = normalize(question).match(/^(?:合計|平均|sum|mean)\s*[:=]?\s*(-?\d+(?:\.\d+)?(?:[、\s]+-?\d+(?:\.\d+)?)+)[?。]?$/);
  if (list) {
    const values = list[1].split(/[、\s]+/).map(Number);
    const sum = values.reduce((a, b) => a + b, 0);
    if (Number.isFinite(sum)) {
      if (skill.steps.includes('sum')) results.push('合計=' + sum);
      if (skill.steps.includes('mean')) results.push('平均=' + sum / values.length);
    }
  }
  return { lesson: skill.lesson, steps, results };
}

export function replay(all: Skill[], candidate: Skill) {
  const key = topic(candidate);
  const active = usable(all).filter(s => topic(s) !== key);
  // Check validity once per replay, not once per stored example.
  const next = validity(candidate, Date.now()) ? active : [...active, candidate];
  const tests: Array<(skills: Skill[]) => boolean> = [];
  // Expectations are fixed outside the planner. A new match must not displace
  // an accepted procedure or fire on the unrelated controls.
  for (const old of active) {
    tests.push(skills => match(skills, old.example).includes(old));
  }
  for (const control of ['おはようございます', 'ありがとう', '自己紹介をお願いします', 'Hello there']) {
    tests.push(skills => match(skills, control).length === 0);
  }
  tests.push(skills => match(skills, candidate.example).includes(candidate));
  for (const [key, input, expected] of [
    ['sum', '合計 3 5 -1', '合計=7'], ['mean', '平均 3 5 -2', '平均=2'],
  ] as const) {
    if (candidate.steps.includes(key)) {
      const example = candidate.triggers.some(t => normalize(t) === key) ? input.replace(/^\S+/, key) : input;
      tests.push(skills => match(skills, example).includes(candidate) && execute(candidate, example).results.includes(expected));
    }
  }
  const before = tests.map(test => test(active));
  const after = tests.map(test => test(next));
  const regressed = before.some((passed, i) => passed && !after[i]);
  return {
    before: before.filter(Boolean).length, after: after.filter(Boolean).length, total: tests.length,
    passed: !regressed && after.every(Boolean) && before.includes(false),
  };
}

export type Planner = (events: Experience[], skills: Skill[], canRetry?: () => boolean) => Promise<Proposal | null>;
