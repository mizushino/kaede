import { createHash } from 'node:crypto';
import { control, type Control } from './control.js';
import type { Evidence } from './model.js';
import { explorationTasks, loadGrowthPreferences, loadInterests } from './materials.js';
import { priorities } from './curiosity.js';
import { curiosityEnabled } from './runner.js';
import type { Outcomes } from './outcomes.js';

export const week = 7 * 86_400_000;
const targets = {
  reliability: '実行失敗を減らす',
  accuracy: '訂正が必要な回答を減らす',
  usefulness: '低評価を減らす',
  simplify: '繰り返す作業を関数化し重複を整理する',
  documentation: '古い知識を再確認し使用例を更新する',
  coverage: '不足する入力パターンやテストを補う',
  combine: '既存の機能を組み合わせて手間を減らす',
  owner: '管理者の目標を優先する',
  interest: 'ワークスペースで選んだ関心事を調べる',
  rest: '探索の休止期間を待つ',
};
export type Task = keyof typeof targets;
export const actions = {
  cache: 'キャッシュの導入・見直し', simplify: '共通処理の抽出・統合', validation: '入力の検証',
  recovery: 'エラー処理の見直し', tests: 'テストの追加', docs: '説明や知識の更新',
  feature: '機能追加', fix: '既存の動作の修正', archive: '重複ファイルの退避',
};
export function recordAction(fingerprint: string, action: keyof typeof actions) {
  control()?.set('action/' + fingerprint, action);
}

const lessons = {
  invalid: '適用できない変更。対象ファイルと置換箇所の一致を確認する',
  reproduce: '修正前に問題を再現できなかった。境界条件を明確にする',
  regression: '検証に失敗。既存の動作と新しいテストの両方を満たす別の方法を試す',
  reverted: '採用後に指標が悪化。以前の方式を避け検証範囲を広げる',
  passed: '共通検証通過',
  ownerCheck: '管理者の独立テストで不合格。入力に依存する特例を避け、一般的な解法を試す',
  baseline: '変更前の検証に失敗。先に検証環境や既存テストを確認する',
  unavailable: '検証環境が利用できない。環境復旧後に再試行する',
};
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');
export function remember(base: string, fingerprint: string, task: Task, outcome: keyof typeof lessons, ms = 0) {
  const db = control()?.db;
  if (!db) return;
  db.prepare('INSERT INTO attempts(time,base,fingerprint,task,outcome,ms) VALUES (?,?,?,?,?,?)')
    .run(Date.now(), base, fingerprint, task, outcome, Math.round(ms));
  db.exec('DELETE FROM attempts WHERE id <= (SELECT MAX(id)-200 FROM attempts)');
}
export function previouslyFailed(base: string, fingerprint: string, trial = fingerprint) {
  // The bounded trial history may expire. Deployment rollbacks never do.
  return !!control()?.db.prepare(`SELECT 1 FROM reverted WHERE fingerprint=?
    UNION ALL SELECT 1 FROM attempts WHERE fingerprint=? AND base=?
      AND outcome IN ('invalid','reproduce','regression') LIMIT 1`).get(fingerprint, trial, base);
}
export function history(run = control(), count = 8) {
  if (!run) return [];
  const rows = run.db.prepare('SELECT time,task,outcome,ms,fingerprint FROM attempts ORDER BY id DESC LIMIT ?').all(count);
  return rows.map(row => ({
    at: new Date(Number(row.time)).toISOString(), task: targets[row.task as Task],
    action: actions[run.get('action/' + row.fingerprint) as keyof typeof actions] || '検証',
    lesson: lessons[row.outcome as keyof typeof lessons], ms: row.ms,
  }));
}

export function recentLessons() {
  return [...new Set(history().filter(row => row.lesson !== lessons.passed)
    .map(({ action, lesson }) => action + '：' + lesson))];
}

export function goalInstructions(env: NodeJS.ProcessEnv, owner: string, exploration?: string) {
  const run = control();
  const curious = curiosityEnabled(env);
  const roadmap = curious ? run?.get('roadmap') : undefined;
  const weekly = exploration || (curious && run?.get('objective'));
  return [
    owner && 'Highest priority owner objective: ' + owner,
    roadmap,
    weekly && weekly !== owner && !roadmap?.includes(weekly) && 'Weekly goal: ' + weekly,
  ].filter(Boolean).join('\n');
}

function rates(o: Outcomes) {
  return {
    reliability: o.completed ? (o.completed - o.success) / o.completed : null,
    accuracy: o.completed ? o.corrected / o.completed : null,
    usefulness: o.up + o.down ? o.down / (o.up + o.down) : null,
  };
}
type Weekly = {
  start: number; task: Task; focus: keyof ReturnType<typeof rates>; baseline: number | null;
  owner: string; interest?: string; round?: Task[]; interestRound?: string[];
};

// A topic is workspace data. Persist only its hash and never interpolate
// its text into system instructions, global reports or the shared journal.
export function selectedInterest(env: NodeJS.ProcessEnv, run = control()) {
  if (!curiosityEnabled(env) || env.GROWTH_OBJECTIVES?.trim() || env.GROWTH_SOURCE_OBJECTIVE?.trim()) return;
  const goal: Weekly | null = JSON.parse(run?.get('goal') || 'null');
  if (goal && goal.task !== 'interest') return;
  const choices = loadInterests(env);
  return (goal ? choices.find(item => digest(item.topic) === goal.interest) : choices[0])?.topic;
}

export function weeklyGoal(run: Control, env: NodeJS.ProcessEnv, o: Outcomes, now: number) {
  const owner = digest(env.GROWTH_SOURCE_OBJECTIVE?.trim() || env.GROWTH_OBJECTIVES?.trim() || '');
  const previous: Weekly | undefined = JSON.parse(run.get('goal') || 'null');
  const current = rates(o);
  const ranked = (Object.keys(current) as (keyof typeof current)[]).filter(k => current[k] !== null)
    .sort((a, b) => current[b]! - current[a]!);
  const focus = ranked[0] ?? 'reliability';
  let goal = previous;
  let review = '';
  if (!previous || now >= previous.start + week || owner !== previous.owner) {
    if (previous) {
      const value = current[previous.focus];
      const from = previous.baseline;
      review = value === null || from === null ? '前回の評価は標本不足' :
        '前回の参考指標「' + targets[previous.focus] + '」' + Math.round(from * 100) + '% → ' +
          Math.round(value * 100) + '% ' + (value < from ? '改善' : value > from ? '悪化' : '維持');
    }
    const priority = owner !== digest('') ? 'owner' : current[focus] ? focus : undefined;
    const settings = !priority && curiosityEnabled(env)
      ? loadGrowthPreferences(env) : undefined;
    const history = priorities(run, now);
    const explore = (settings?.exploration ?? explorationTasks).filter(t => history.available(t));
    // Reorder within a round, never at the expense of an unexplored topic.
    const choices = (settings?.interests ?? []).map(item => ({ id: digest(item.topic), priority: item.priority }))
      .filter(c => history.available(c.id));
    let interests = previous?.interestRound ?? [];
    if (choices.length && choices.every(c => interests.includes(c.id))) interests = [];
    const lastTopic = choices.length ? run.get('lastInterest') : undefined;
    const rank = (c: typeof choices[number]) => c.priority + history.benefit(c.id) * 2;
    const choice = previous?.task === 'interest' && explore.length ? undefined :
      choices.filter(c => !interests.includes(c.id)).sort((a,b) => rank(b) - rank(a))[0];
    if (choice) interests = [...interests.filter(id => choices.some(c => c.id === id)), choice.id];
    let task: Task | undefined = choice ? 'interest' : priority;
    let round = previous?.round ?? [];
    if (!task && explore.length) {
      const last = round.at(-1) ?? previous?.task;
      if (explore.every(t => round.includes(t))) round = [];
      const remaining = explore.filter(t => !round.includes(t));
      if (remaining.length > 1) {
        const counts = run.db.prepare('SELECT task, count(*) AS n FROM attempts GROUP BY task').all();
        const count = (t: Task) => Number(counts.find(c => c.task === t)?.n || 0);
        remaining.sort((a,b) => history.benefit(b) - history.benefit(a) ||
          Number(a === last) - Number(b === last) || count(a) - count(b));
      }
      task = remaining[0];
      round = [...round, task];
    }
    task ??= 'rest';
    goal = { start: now, task, focus, baseline: current[focus], owner, round,
      interest: choice?.id, interestRound: interests };
    if (goal.interest && goal.interest !== lastTopic) run.set('lastInterest', goal.interest);
    run.set('goal', JSON.stringify(goal));
    if (run.get('objective') !== targets[task]) run.set('objective', targets[task]);
    if ((run.get('review') ?? '') !== review) run.set('review', review);
  }
  const strengths = ranked.length > 1 && current[ranked.at(-1)!] !== current[focus]
    ? '相対的に良好な項目「' + targets[ranked.at(-1)!] + '」' : '';
  const report = ['週間目標「' + targets[goal!.task] + '」', strengths, review].filter(Boolean).join('　');
  return { task: goal!.task, report, review, objective: targets[goal!.task] };
}

export function urgent(e: Evidence) {
  return !!(e.failures || e.down || e.corrections);
}

const milestones = [
  '失敗を再現して原因を絞る',
  '異なる解決方法を比較する',
  '別の入力や境界条件で確かめる',
  '採用前後の結果を比較し、効果の乏しい変更を見直す',
];
type Horizon = Pick<Weekly, 'start' | 'owner' | 'focus' | 'baseline' | 'task'> & {
  samples: number; observed: number; flat: number; best: number | null;
};

// Do not count repeated views of the same seven-day window as stagnation.
// Persist only coarse measures and the digest of the operator objective.
export function roadmap(run: Control, o: Outcomes, now: number) {
  const goal = JSON.parse(run.get('goal')!) as Weekly;
  let plan = JSON.parse(run.get('horizon') || 'null') as Horizon | null;
  const count = (key: Weekly['focus']) => key === 'usefulness' ? o.up + o.down : o.completed;
  const current = rates(o);
  let review = '';
  if (!plan || plan.owner !== goal.owner || now >= plan.start + 4 * week) {
    if (plan && plan.owner === goal.owner) {
      const to = current[plan.focus];
      review = plan.samples >= 5 && count(plan.focus) >= 5 && plan.baseline !== null && to !== null
        ? '前期の参考指標「' + targets[plan.focus] + '」' + Math.round(plan.baseline*100) + '% → ' + Math.round(to*100) + '%'
        : '前期の評価は標本不足';
    }
    plan = { ...goal, start: now, samples: count(goal.focus), observed: now, flat: 0, best: goal.baseline };
  }
  const value = current[plan.focus];
  const stage = Math.min(3, Math.max(0, Math.floor((now-plan.start) / week)));
  if (now >= plan.observed + week && o.last > plan.observed && count(plan.focus) >= 5 && value !== null) {
    const improved = plan.best === null || value < plan.best;
    plan.flat = improved || !value ? 0 : plan.flat+1;
    if (improved) plan.best = value;
    plan.observed = now;
  }
  run.set('horizon', JSON.stringify(plan));
  const trials = run.db.prepare("SELECT outcome FROM attempts WHERE time>=? AND outcome NOT IN ('baseline','unavailable') ORDER BY id DESC LIMIT 3")
    .all(now-week);
  const stuck = plan.flat >= 2 || (trials.length === 3 && trials.every(row => row.outcome !== 'passed'));
  const next = stuck ? '停滞を検出。前の方法を避け、課題を一つに絞って最小の再現例から試す' : milestones[stage];
  const objective = '4週間の目標「' + targets[plan.task] + '」第' + (stage+1) + '週　' + next;
  run.set('roadmap', objective);
  return [review, objective].filter(Boolean).join('\n');
}
