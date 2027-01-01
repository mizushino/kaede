import type { Control } from './control.js';
import type { Experience } from './skills.js';
import { defaultPolicy } from './materials.js';
import { priorities } from './curiosity.js';

// Only these fixed categories and aggregate counts can leave the observation step.
export const questions = {
  context: '訂正された条件の取り違えを防ぐ',
  recovery: '回答できなかった依頼の復旧手順を見直す',
  capability: '実行できなかった依頼の代替手段を調べる',
  evidence: '根拠の不足した回答を減らす',
  style: '低評価の回答の長さや形式を見直す',
  tool: '繰り返す作業の手順を簡略化する',
};
export type Topic = keyof typeof questions;
type Resolution = { through: number; sha: string };
function resolved(run?: Control): Partial<Record<Topic, Resolution>> {
  return JSON.parse(run?.get('resolvedQuestions') || '{}');
}

export function reopenAfterRollback(run: Control, sha: string) {
  const entries = resolved(run);
  for (const [key, value] of Object.entries(entries)) {
    if (value.sha === sha) {
      delete entries[key as Topic];
      run.set('resolvedQuestions', JSON.stringify(entries));
    }
  }
}

// A follow-up or edit dates only the evidence in that particular reply.
export function answerEvidence(event: Experience) {
  const times: { unsupported?: number; unanswered?: number; uncertain?: number } = {};
  if (!event.answer) return times;
  const fallback = event.replyAt ?? event.signalAt ?? event.at;
  const answers = event.answerTimes ? event.answer.split('\n') : [event.answer];
  for (const [i, text] of answers.entries()) {
    const at = event.answerTimes?.[i] ?? fallback;
    if (/未対応|機能がありません|対応できません|実行できません|not supported|unable to perform/i.test(text)) {
      times.unsupported = Math.max(times.unsupported ?? 0, at);
    }
    if (/回答できません|答えられません|cannot answer/i.test(text)) {
      times.unanswered = Math.max(times.unanswered ?? 0, at);
    }
    if (/確認できません|分かりません|わかりません|未確認|不明です|自信がありません|not sure|cannot verify/i.test(text)) {
      times.uncertain = Math.max(times.uncertain ?? 0, at);
    }
  }
  return times;
}

// Count one issue per request. Only evidence of that issue can move it
// past a resolution date. A later reaction leaves the original failure date intact.
function issueSignal(event: Experience, toolFailed: boolean, repeated: boolean, evidence: ReturnType<typeof answerEvidence>):
  { topic: Topic; at: number } | undefined {
  const fallback = event.signalAt ?? event.at;
  if (event.correction) return { topic: 'context', at: event.correctionAt ?? fallback };
  if (toolFailed || evidence.unsupported !== undefined) {
    const at = Math.max(toolFailed ? event.toolFailureAt ?? fallback : 0, evidence.unsupported ?? 0);
    return { topic: 'capability', at };
  }
  const providerFailed = event.failure === 'provider';
  if (providerFailed || evidence.unanswered !== undefined) {
    const at = Math.max(providerFailed ? event.providerFailureAt ?? fallback : 0, evidence.unanswered ?? 0);
    return { topic: 'recovery', at };
  }
  if (event.feedback === 'up') return;
  if (evidence.uncertain !== undefined) return { topic: 'evidence', at: evidence.uncertain };
  if (event.feedback === 'down') return { topic: 'style', at: event.downAt ?? fallback };
  if (repeated) return { topic: 'tool', at: event.at };
}

export class OpenQuestions {
  private readonly signals = new Map<Topic, { at: number; existing: boolean }[]>();
  private readonly samples = new Map<string, { total: number; issues: Partial<Record<Topic, number>> }>();

  observe(event: Experience, repeated: boolean, evidence = answerEvidence(event)) {
    const toolFailed = event.failure === 'tool' || Object.values(event.functions ?? {}).includes('failed');
    const signal = issueSignal(event, toolFailed, repeated, evidence);
    // A missing Discord reference alone is inconclusive for batched
    // questions, pending replies and image-only replies.
    if (event.revision && (event.replyId || event.failure || toolFailed)) {
      const sample = this.samples.get(event.revision) ?? { total: 0, issues: {} as Partial<Record<Topic, number>> };
      if (event.failure !== 'provider') {
        sample.total++;
        if (signal) sample.issues[signal.topic] = (sample.issues[signal.topic] ?? 0) + 1;
      }
      this.samples.set(event.revision, sample);
    }
    if (!signal) return;
    const { topic, at } = signal;
    const signals = this.signals.get(topic) ?? [];
    signals.push({ at, existing: !!(event.used?.length || event.withheld) });
    this.signals.set(topic, signals);
  }

  // An accepted patch or a passing test alone never closes a question.
  assess(run: Control, topic: Topic, before: string, after: string, minimum: number, deployed: number, now: number) {
    const a = this.samples.get(before), b = this.samples.get(after);
    if (!a || !b || Math.min(a.total, b.total) < minimum) return;
    const previous = a.issues[topic] ?? 0, current = b.issues[topic] ?? 0;
    if (previous < 2) return;
    if (!current) {
      // An unassigned request or provider outage must not disappear simply
      // because it was excluded from the before/after comparison.
      if (this.signals.get(topic)?.some(s => s.at > deployed)) return;
      run.set('resolvedQuestions', JSON.stringify({ ...resolved(run), [topic]: { through: now, sha: after } }));
    }
    return previous / a.total > current / b.total;
  }

  ranked(policy = defaultPolicy, run?: Control, now = Date.now()) {
    const done = resolved(run);
    const history = run && priorities(run, now);
    return [...this.signals].map(([topic, signals]) => {
      const cutoff = done[topic]?.through;
      const open = cutoff === undefined ? signals : signals.filter(s => s.at > cutoff);
      const count = open.length, existing = open.filter(s => s.existing).length;
      const title = questions[topic];
      const { impact, effort, upkeep } = policy.questions[topic];
      // Reuse an existing procedure first. A new tool needs recurrent demand
      // sufficient to justify both its implementation and its ongoing cost.
      const value = count * impact - (existing ? 1 : effort + upkeep);
      const allowTool = policy.strategy === 'balanced' && !existing && count >= 2 && value >= 3;
      const key = 'issue/' + topic;
      const score = value + (history?.benefit(key) ?? 0);
      const paused = history?.available(key) === false;
      return { topic, title, count, existing, score, allowTool, paused };
    }).filter(row => row.count > 0).sort((a, b) => b.score - a.score || b.count - a.count || a.topic.localeCompare(b.topic));
  }

  report(policy = defaultPolicy, run?: Control, now = Date.now()) {
    const rows = this.ranked(policy, run, now);
    const done = resolved(run);
    const closed = (Object.keys(done) as Topic[]).filter(topic => !rows.some(row => row.topic === topic));
    return [
      rows.length ? '未解決の課題（推定・優先順）' : '',
      ...rows.map(q => (done[q.topic] ? '再発　' : '') + q.title + '　' + q.count + '件・' +
        (q.paused ? '自主探索を休止中' : q.existing ? '既存手順を再確認' : q.score < 1 ? '観察継続' : q.allowTool ? '道具も比較' : '手順を優先')),
      ...closed.map(topic => '解決済み　' + questions[topic]),
    ].filter(Boolean).join('\n');
  }
}

export type Priority = ReturnType<OpenQuestions['ranked']>[number];
