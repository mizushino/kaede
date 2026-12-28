import { normalize, operations, type Skill, type Experience, type Proposal } from './skills.js';

type Step = Proposal['steps'][number];
const patterns: [RegExp, Step][] = [
  [/箇条書き|リスト形式/, 'bullets'], [/簡潔|短く|結論|要約/, 'concise'],
  [/表形式|比較|表に/, 'compare'], [/天気|傘|降水|雨予報/, 'rain'],
  [/出典|ソース|最新|ニュース/, 'sources'], [/平均|mean/i, 'mean'], [/合計|\bsum\b/i, 'sum'],
];

export function localPlan(events: Experience[], skills: Skill[] = [], curious = true): Proposal | null {
  const ranked = events.filter(e => !e.reviewed).sort((a, b) => priority(b) - priority(a) || b.at - a.at);
  for (const e of ranked) {
    const repeated = events.filter(other => normalize(other.question) === normalize(e.question)).length;
    if (!priority(e) && repeated < 2) continue;
    const text = [e.question, e.correction].join(' ');
    const triggers = patterns.flatMap(([pattern]) => e.question.match(pattern)?.[0] ?? []);
    const topic = e.question.replace(/今後は|これからは|覚えて|ください/g, '').split(/は|を|の|について|[、。!?！？\s]/).find(t => t.length >= 2);
    if (!triggers.length && topic) triggers.push(topic.slice(0, 40));
    if (!triggers.length) continue;
    const steps = patterns.filter(([pattern]) => pattern.test(text)).map(([, step]) => step);
    if (e.failure) steps.unshift('recovery');
    if (e.feedback === 'down' || e.correction || !steps.length) steps.push('verify');
    const reason = e.correction ? '訂正' : e.failure ? '実行失敗' : e.feedback === 'down' ? '低評価'
      : e.feedback === 'up' ? '好評だった回答' : /覚えて|今後は|これからは/.test(text) ? '明示された希望' : '繰り返しの依頼';
    const lesson = e.correction || (/覚えて|今後は|これからは/.test(e.question) ? e.question : '')
      || (e.feedback === 'up' && e.answer ? '過去の好評例（事実は再確認） ' + e.answer : reason + 'を踏まえ、' + operations[steps[0]]);
    return {
      source: e.id, goal: triggers[0] + 'の回答を改善（' + reason + '）',
      triggers: triggers.slice(0, 4), steps: steps.slice(0, 5), lesson: lesson.slice(0, 160),
    };
  }
  if (!curious) return null;
  // Related requests with different inputs can reveal a missing procedure
  // even when every reply was well received.
  for (const [pattern, step] of patterns) {
    if (skills.some(s => s.steps.includes(step))) continue;
    const matches = events.filter(e => pattern.test(e.question) && !e.failure && !e.correction && e.feedback !== 'down');
    const fresh = matches.findLast(e => !e.reviewed);
    if (!fresh || new Set(matches.map(e => normalize(e.question))).size < 2) continue;
    const triggers = [...new Set(matches.map(e => e.question.match(pattern)![0]))];
    const trigger = fresh.question.match(pattern)![0];
    const usable = [trigger, ...triggers.filter(t => t !== trigger)].filter(t => t.length >= 2 || t === '傘');
    if (!usable.includes(trigger)) continue;
    return {
      source: fresh.id, goal: '好奇心からの提案　' + trigger + 'の依頼に共通する手順を試す',
      lesson: operations[step], triggers: usable.slice(0, 4), steps: [step],
    };
  }
  return null;
}

function priority(e: Experience): number {
  if (e.correction || /覚えて|今後は|これからは/.test(e.question)) return 4;
  if (e.feedback === 'down') return 3;
  if (e.failure) return 2;
  return e.feedback === 'up' ? 1 : 0;
}
