import type { Control } from './control.js';
import { explorationTasks, growthPolicy } from './materials.js';
import type { WorkspaceImpact } from './outcomes.js';
import type { Topic } from './questions.js';
import { curiosityEnabled } from './runner.js';
import type { Task } from './strategy.js';

const day = 86_400_000;
type Trial = { sha: string; topic?: Topic; key: string; deployed?: number; reviewed?: boolean };
type Result = { key: string; benefit: number; until: number };
type Learning = { trials: Trial[]; results: Result[] };
function learning(run: Control): Learning {
  return JSON.parse(run.get('explorations') || '{"trials":[],"results":[]}');
}

function save(run: Control, history: Learning) {
  // Fixed topic/task keys and digests only. Never retain a proposal or a prompt.
  run.set('explorations', JSON.stringify({
    trials: history.trials.slice(-64), results: history.results.slice(-64),
  }));
}

export function priorities(run: Control, now: number) {
  const { results } = learning(run);
  const records = new Map(results.map(row => [row.key, row]));
  return {
    available: (key: string) => (records.get(key)?.until ?? 0) <= now,
    benefit: (key: string) => records.get(key)?.benefit ?? 0,
  };
}

function adjust(history: Learning, key: string, useful: boolean, now: number, days: number) {
  const previous = history.results.find(item => item.key === key)?.benefit ?? 0;
  const benefit = useful ? Math.min(3, previous + 1) : Math.max(0, previous - 1);
  history.results = history.results.filter(item => item.key !== key);
  history.results.push({ key, benefit, until: useful ? 0 : now + days * day });
}

// No proposal is a reason to pause. An unmerged proposal or a failed
// environment check is not evidence of a conversation improvement.
export function trackExploration(run: Control, env: NodeJS.ProcessEnv, now: number,
  task: Task, topic?: Topic, sha?: string) {
  if (!curiosityEnabled(env) || task === 'owner') return;
  const key = topic ? 'issue/' + topic : task === 'interest'
    ? JSON.parse(run.get('goal') || '{}').interest : explorationTasks.find(t => t === task);
  if (!key) return;
  const history = learning(run);
  if (sha) history.trials.push({ sha, topic, key });
  else adjust(history, key, false, now, growthPolicy(env).cooldownDays);
  save(run, history);
}

export function noteReversion(run: Control, env: NodeJS.ProcessEnv, sha: string, now: number) {
  const history = learning(run);
  const trial = history.trials.find(row => row.sha === sha);
  if (!trial) return;
  adjust(history, trial.key, false, now, growthPolicy(env).cooldownDays);
  history.trials = history.trials.filter(item => item !== trial);
  run.set('explorationReview', '取り消した変更の評価を解除し、この探索を一時休止します。');
  save(run, history);
}

export function reviewExploration(run: Control, env: NodeJS.ProcessEnv, impact: WorkspaceImpact,
  parent: string, sha: string, now: number, file?: string) {
  if (!curiosityEnabled(env)) return;
  const history = learning(run);
  const trial = history.trials.find(row => row.sha === sha);
  if (!trial || trial.reviewed) return;
  if (trial.deployed === undefined) {
    trial.deployed = now;
    save(run, history);
    return;
  }
  const { review, cooldownDays } = growthPolicy(env);
  if (now - trial.deployed < review.days * day) return;
  const { old, next } = impact.comparison(parent, sha, file);
  if (!next || next.completed < review.minSamples) return;
  const changes: number[] = [];
  if (old) {
    const compare = (metric: string, a: number, n: number, b: number, m: number) => {
      if ((review.metric === 'balanced' || metric === review.metric) && Math.min(n, m) >= review.minSamples) {
        changes.push(a / n - b / m);
      }
    };
    if (file) compare('reliability', old.completed - old.success, old.completed, next.completed - next.success, next.completed);
    compare('accuracy', old.corrected, old.replies, next.corrected, next.replies);
    compare('usefulness', old.down, old.up + old.down, next.down, next.up + next.down);
  }
  // A newly added tool has no prior sample. Do not credit it for an apparent
  // improvement if its own executions failed or the chosen measure got worse.
  const failed = file && next.success < next.completed &&
    (!old || old.completed < review.minSamples || next.success / next.completed < old.success / old.completed);
  let useful: boolean | undefined;
  if (failed || changes.some(c => c < 0)) useful = false;
  else if (review.metric !== 'balanced' && !changes.length) return;
  else if (trial.topic) {
    useful = impact.questions.assess(run, trial.topic, parent, sha, review.minSamples, trial.deployed, now);
  } else if (changes.length) useful = changes.some(c => c > 0);
  if (useful === undefined) return;
  adjust(history, trial.key, useful, now, cooldownDays);
  trial.reviewed = true;
  save(run, history);
  run.set('explorationReview', useful ? '採用後の指標が改善。次回の探索で優先します。'
    : '改善を確認できなかったため、この探索を' + cooldownDays + '日間休みます。');
}
