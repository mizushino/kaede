import { skillImpact } from './outcomes.js';
import type { Evaluation, Profile } from './profile_store.js';
import { skillStates } from './skills.js';

function scoreText(score: Evaluation) {
  return `再現テスト ${score.before}/${score.total} → ${score.after}/${score.total}`;
}

export function summary(p?: Profile): string {
  if (!p) return 'このチャンネルにはまだ学習データがありません。';
  const lines = [
    `経験 ${p.events.length} 件（👍 ${p.events.filter(e => e.feedback === 'up').length} / 👎 ${p.events.filter(e => e.feedback === 'down').length}）・習得 ${p.skills.length} 件`,
    ...p.reports.slice(-3).map(r => `${new Date(r.at).toISOString().slice(0, 10)} ${r.status}　${r.goal}${r.score ? '　' + scoreText(r.score) : ''}`),
  ];
  if (p.archive?.length) lines.push('保管中 ' + p.archive.length + '件　/growth memory で確認');
  if (p.compare) lines.push('手順の比較に参加中　/growth compare で変更');
  const states = skillStates(p.skills);
  const inactive = p.skills.filter(s => states.get(s)).length;
  if (inactive) lines.push('停止中 ' + inactive + '件　/growth memory で確認');
  for (const skill of p.skills.slice(-3).reverse()) {
    lines.push(`・${skill.goal}　${skill.lesson}`, states.get(skill) || skillImpact(skill, p.events));
  }
  return lines.join('\n').slice(0, 1950);
}

export function skillList(p: Profile, page: number) {
  const all = [...p.skills, ...(p.archive ?? [])];
  const states = skillStates(p.skills);
  const pages = Math.max(1, Math.ceil(all.length / 5));
  if (!Number.isInteger(page) || page < 1 || page > pages) return 'ページは1〜' + pages + 'です。';
  return ['手順 ' + page + '/' + pages, ...all.slice((page - 1) * 5, page * 5).map(s => [
    s.source, (states.get(s) ?? '保管中') || '利用中',
    s.lesson,
  ].join('　'))].join('\n');
}
