import { sensitive, unsafeLesson } from './review.js';
import { operations, operationKey, description } from './materials.js';
import type { Evidence } from './model.js';
import { z } from 'zod';

export { sensitive, operations };

// The learner can compose these operations. It never supplies code, paths,
// regular expressions, permissions or the expected answers to the replay tests.
const shortText = z.string().trim().min(1).max(160).refine(s => !sensitive(s));
export const proposalSchema = z.strictObject({
  source: z.string().regex(/^\d+$/),
  goal: shortText,
  lesson: shortText,
  triggers: z.array(z.string().trim().min(1).max(40).refine(t => t.length >= 2 || t === '傘')).min(1).max(4),
  steps: z.array(operationKey).max(5),
});
// A proposal from an AI must first pass proposalSchema. Only the local
// planner can attach the exact step wording shown to the participant.
export const previewSchema = proposalSchema.extend({
  descriptions: z.array(description).max(5).optional(),
}).refine(p => !p.descriptions || p.descriptions.length === p.steps.length);
export type Proposal = z.infer<typeof previewSchema>;
export type Skill = Proposal & { example: string; created: number; adopted?: number; confirmed?: number; disputed?: boolean; lastUsed: number; confidence: number };
export type Experience = {
  id: string;
  at: number;
  question: string;
  replyId?: string;
  answer?: string;
  feedback?: 'up' | 'down';
  failure?: 'tool' | 'provider';
  correction?: string;
  used?: string[];
  withheld?: string;
  forecast?: number;
  reviewed?: boolean;
  revision?: string;
  signalAt?: number;
  // One outcome per executed workspace function, keyed by the same digest as usage.
  functions?: Record<string, 'passed' | 'failed'>;
  pendingDelivery?: { source?: Evidence; issues?: Evidence };
  counted?: { failure?: true; correction?: true; down?: true; suspendedDown?: ('source' | 'issues')[] };
};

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
  return text.replace(/<[@#][!&]?\d+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 320);
}

export const normalize = (s: string) => s.normalize('NFKC').toLowerCase();

const day = 86_400_000;

export function conflict(a: Skill, b: Skill) {
  // A newer approval shadows the same topic. Keep the old version for undo.
  const topics = (s: Skill) => [...new Set(s.triggers.map(normalize))].sort();
  return JSON.stringify(topics(a)) === JSON.stringify(topics(b));
}

export function validity(skill: Skill, all: Skill[], now = Date.now()) {
  const text = [skill.goal, skill.lesson, ...skill.triggers, ...(skill.descriptions ?? [])].join(' ');
  if (unsafeLesson(text) || sensitive(text) || falseEquality(text)) return '安全上の理由で停止';
  if (all.slice(all.indexOf(skill)+1).some(s => conflict(skill, s))) return '新版に置換';
  if (skill.disputed) return '訂正または低評価のため要確認';
  const duration = /最新|今日|現在|時点|ニュース|天気|価格|料金|バージョン|current|latest/i.test(text) ? 7 : 90;
  const verified = skill.confirmed ?? skill.adopted ?? skill.created;
  if (now < verified || now - verified >= duration*day) return '期限切れ';
  return '';
}

export function usable(all: Skill[]) {
  return all.filter(s => !validity(s, all));
}

export function recall(skills: Skill[], question: string): Skill[] {
  const text = normalize(question);
  return usable(skills).map(skill => ({
    skill,
    match: Math.max(0, ...skill.triggers.map(t => text.includes(normalize(t)) ? t.length : 0)),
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
  const active = usable(all).filter(s => !conflict(s, candidate));
  const next = [...active, candidate];
  const tests: Array<(skills: Skill[]) => boolean> = [];
  // Expectations are fixed outside the planner. A new match must not displace
  // an accepted procedure or fire on the unrelated controls.
  for (const old of active) {
    tests.push(skills => recall(skills, old.example).includes(old));
  }
  for (const control of ['おはようございます', 'ありがとう', '自己紹介をお願いします', 'Hello there']) {
    tests.push(skills => recall(skills, control).length === 0);
  }
  tests.push(skills => recall(skills, candidate.example).includes(candidate));
  for (const [key, input, expected] of [
    ['sum', '合計 3 5 -1', '合計=7'], ['mean', '平均 3 5 -2', '平均=2'],
  ] as const) {
    if (candidate.steps.includes(key)) {
      const example = candidate.triggers.some(t => normalize(t) === key) ? input.replace(/^\S+/, key) : input;
      tests.push(skills => recall(skills, example).includes(candidate) && execute(candidate, example).results.includes(expected));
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

export type Planner = (events: Experience[], skills: Skill[]) => Promise<Proposal | null>;
