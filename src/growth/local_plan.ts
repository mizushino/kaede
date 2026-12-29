import { excerpt, normalize, type Skill, type Experience, type Proposal } from './skills.js';
import { defaultVocabulary } from './materials.js';

type Step = Proposal['steps'][number];

// Treat workspace keywords as literal text. Keep English operations such
// as "sum" from matching an unrelated word like "summary".
function match(question: string, words: string[]) {
  const text = normalize(question);
  const tokens = Array.from(text.matchAll(/\b[a-z]+\b/g));
  let first = Infinity;
  let matched: string | undefined;
  for (const word of words) {
    const needle = normalize(word);
    const position = /^[a-z]+$/.test(needle)
      ? tokens.find(token => token[0] === needle)?.index ?? -1
      : text.indexOf(needle);
    if (position !== -1 && position < first) {
      first = position;
      matched = word;
    }
  }
  return matched;
}

function positive(e: Experience) {
  return !e.failure && !e.correction && e.feedback !== 'down';
}

const teaching = '(?:覚えて(?:おいて)?|学習して|記憶して)(?:ください|ほしい)?ね?';
const opening = new RegExp('^' + teaching + '[、。,:：!！\\s]+');
const closing = new RegExp('(?:って|と)?[、。,:：\\s]*' + teaching + '$');

// Only a single, explicit request can skip waiting for regular reflection.
// Leave questions, negations and ambiguous statements for the full planner.
export function explicitPlan(
  event: Experience,
  source: typeof defaultVocabulary | (() => typeof defaultVocabulary) = defaultVocabulary,
): Proposal | null {
  if (event.reviewed || !positive(event) || event.question.length > 160) return null;
  if (!/今後は|これからは|覚えて|学習して|記憶して/.test(event.question)) return null;
  const request = excerpt(event.question).replace(/[。!！]+$/, '');
  const lesson = request.replace(opening, '').replace(/^(?:今後は|これからは)[、,:：\s]*/, '')
    .replace(closing, '').trim();
  if (!lesson || lesson === request || /[?？。!！]|ない|なく|ません|やめて|禁止|忘れて|覚えて|学習して|記憶して/.test(lesson)) return null;
  if (/どう(?:して|する)$|^[^はをに]+を$/.test(lesson)) return null;
  if (!/(?:て|で|を|に|く|から|する|ください|ほしい|お願い(?:します)?|箇条書き|表形式)ね?$/.test(lesson)) return null;

  // Retrieve 「献立を箇条書きで」 by its subject so the style applies only to menus.
  const subject = lesson.split(/は|を|に|[、,\s]/, 1)[0];
  if (subject.length > 40 || (subject.length < 2 && subject !== '傘')) return null;
  const vocabulary = typeof source === 'function' ? source() : source;
  const patterns = Object.entries(vocabulary.keywords) as [Step, string[]][];
  const steps = patterns.filter(([, words]) => match(lesson, words)).map(([step]) => step);
  // Discord actions require asynchronous verification by createPlanner.
  if (steps.length > 5 || steps.includes('reaction') || steps.includes('edit')) return null;
  if (!steps.length) steps.push('verify');

  const topic = match(subject, patterns.flatMap(([, words]) => words)) ?? subject;
  const descriptions = steps.map(key => vocabulary.procedures[key]);
  return {
    source: event.id, goal: topic + 'の回答を改善（明示された希望）', lesson, triggers: [topic], steps,
    ...(steps.some((key, i) => descriptions[i] !== defaultVocabulary.procedures[key]) && { descriptions }),
  };
}

function questionCounts(events: Experience[]) {
  const counts = new Map<string, number>();
  for (const event of events) {
    const question = normalize(event.question);
    counts.set(question, (counts.get(question) ?? 0) + 1);
  }
  return counts;
}

// Index the full history once. The planner receives only repetition counts
// and matching operation names, never the text of reviewed conversations.
export function reviewedPatterns(reviewed: Experience[], curious: boolean, vocabulary: typeof defaultVocabulary) {
  const counts = questionCounts(reviewed);
  const prior = curious ? [...new Set(reviewed.filter(positive).map(e => normalize(e.question)))] : [];
  const related = Object.entries(vocabulary.keywords).map(([step, words]) => ({
    step, words, examples: prior.filter(question => match(question, words)),
  }));
  return (event: Experience) => {
    const question = normalize(event.question);
    const steps = positive(event) ? related
      .filter(({ words, examples }) => examples.some(other => other !== question) && match(question, words))
      .map(({ step }) => step) : [];
    return { previousMatches: counts.get(question), relatedSteps: steps.length ? steps : undefined };
  };
}

export function localPlan(events: Experience[], skills: Skill[] = [], curious = true, vocabulary = defaultVocabulary): Proposal | null {
  const patterns = Object.entries(vocabulary.keywords) as [Step, string[]][];
  const operations = vocabulary.procedures;
  const counts = questionCounts(events);
  const ranked = events.filter(e => !e.reviewed).sort((a, b) => priority(b) - priority(a) || b.at - a.at);
  for (const e of ranked) {
    if (!priority(e) && counts.get(normalize(e.question))! < 2) continue;
    const text = [e.question, e.correction].join(' ');
    const triggers = patterns.flatMap(([, words]) => match(e.question, words) ?? []);
    const topic = e.question.replace(/今後は|これからは|覚えて|ください/g, '').split(/は|を|の|について|[、。!?！？\s]/).find(t => t.length >= 2);
    if (!triggers.length && topic) triggers.push(topic.slice(0, 40));
    if (!triggers.length) continue;
    const steps = patterns.filter(([, words]) => match(text, words)).map(([step]) => step);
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
  for (const [step, words] of patterns) {
    if (skills.some(s => s.steps.includes(step))) continue;
    const matches = events.filter(e => match(e.question, words) && positive(e));
    const fresh = matches.findLast(e => !e.reviewed);
    if (!fresh || new Set(matches.map(e => normalize(e.question))).size < 2) continue;
    const triggers = [...new Set(matches.map(e => match(e.question, words)!))];
    const trigger = match(fresh.question, words)!;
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
