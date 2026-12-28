import type { Experience } from './skills.js';
import { defaultPolicy } from './materials.js';

// Only these fixed categories and aggregate counts can leave the observation step.
export const questions = {
  context: '訂正された条件の取り違えを防ぐ',
  recovery: '回答できなかった依頼の復旧手順を見直す',
  capability: '実行できなかった依頼の代替手段を調べる',
  evidence: '根拠の不足した回答を減らす',
  style: '低評価の回答の長さや形式を見直す',
  tool: '繰り返す作業の手順を簡略化する',
};
type Topic = keyof typeof questions;

export class OpenQuestions {
  private readonly counts = new Map<Topic, { count: number; existing: number }>();

  observe(event: Experience, repeated: boolean, uncertain: boolean) {
    // At most one issue per request. A missing Discord reference alone is
    // inconclusive (batched questions, pending replies and image-only replies).
    const answer = event.answer ?? '';
    const topic = event.correction ? 'context'
      : event.failure === 'tool' || /未対応|機能がありません|対応できません|実行できません|not supported|unable to perform/i.test(answer) ? 'capability'
      : event.failure || /回答できません|答えられません|cannot answer/i.test(answer) ? 'recovery'
      : event.feedback === 'up' ? undefined
      : uncertain ? 'evidence' : event.feedback === 'down' ? 'style' : repeated ? 'tool' : undefined;
    if (!topic) return;
    const counts = this.counts.get(topic) ?? { count: 0, existing: 0 };
    counts.count++;
    if (event.used?.length || event.withheld) counts.existing++;
    this.counts.set(topic, counts);
  }

  ranked(policy = defaultPolicy) {
    return [...this.counts].map(([topic, { count, existing }]) => {
      const title = questions[topic];
      const { impact, effort, upkeep } = policy.questions[topic];
      // Reuse an existing procedure first. A new tool needs recurrent demand
      // sufficient to justify both its implementation and its ongoing cost.
      const score = count * impact - (existing ? 1 : effort + upkeep);
      const allowTool = policy.strategy === 'balanced' && !existing && count >= 2 && score >= 3;
      return { topic, title, count, existing, score, allowTool };
    }).sort((a, b) => b.score - a.score || b.count - a.count || a.topic.localeCompare(b.topic));
  }

  report(policy = defaultPolicy) {
    const rows = this.ranked(policy);
    if (!rows.length) return '';
    return '未解決の課題（推定・優先順）\n' + rows.map(q =>
      q.title + '　' + q.count + '件・' + (q.existing ? '既存手順を再確認' :
        q.score < 1 ? '観察継続' : q.allowTool ? '道具も比較' : '手順を優先')).join('\n');
  }
}

export type Priority = ReturnType<OpenQuestions['ranked']>[number];
