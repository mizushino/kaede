import { growthLimit } from '../core/growth_settings.js';
import { control } from './control.js';
import { reopenAfterRollback } from './questions.js';
import { noteReversion, reviewExploration } from './curiosity.js';
import { deployedActivity } from './maintenance.js';
import { digest, remember, type Task } from './strategy.js';
import { git, workspace } from './workspace.js';
import type { WorkspaceImpact } from './outcomes.js';

// The latest review is read on demand. Never store a file name, commit ID,
// conversation, or function argument in this summary.
function reportReview(result: string, now: number) {
  const run = control()!;
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: run.zone }).format(now);
  const text = '自己改修レビュー（' + day + '）' + result;
  if (run.get('workspaceReview') !== text) run.set('workspaceReview', text);
}

export async function automaticRollback(env: NodeJS.ProcessEnv, impact: WorkspaceImpact, now = Date.now()) {
  const run = control();
  if (!run) return;
  const enabled = /^(1|true|yes|on|enabled)$/i.test(env.GROWTH_AUTO_ROLLBACK?.trim() || '1');
  const { main, read, dir } = await workspace(env);
  const reverted = run.get('reversal/' + main);
  if (reverted) {
    reopenAfterRollback(run, reverted);
    noteReversion(run, env, reverted, now);
    run.set('reversal/' + main, '');
    reportReview('手動の取り消しを確認。以前の改善評価を解除', now);
  }
  const change = run.db.prepare('SELECT parent,fingerprint,task FROM changes WHERE sha=?').get(main);
  if (!change) return;
  const parent = String(change.parent);
  const min = Math.max(10, growthLimit(env, 'GROWTH_ROLLBACK_MIN_SAMPLES'));
  const drop = Math.max(10, growthLimit(env, 'GROWTH_ROLLBACK_DROP_PERCENT')) / 100;
  const files = await git(dir, ['diff-tree', '--no-commit-id', '-r', '--name-only', '--no-renames',
    '--diff-filter=AM', '-z', parent, main]);
  const changed = files.split('\0').filter(Boolean);
  const file = changed.find(name => !name.startsWith('tests/') && !name.startsWith('.growth-archive/'));
  const activity = deployedActivity(env, dir, changed, now);
  const functionId = activity && file ? digest(file) : undefined;
  if ((!activity || activity === 'used') && impact.regression(parent, main, min, drop, functionId)) {
    if (enabled) return undoRevision(env, main, false, now);
    reportReview('悪化を検知（自動復元は無効）', now);
    return;
  }
  if (await read('rev-parse', '--abbrev-ref', 'HEAD') !== 'main' ||
      await read('--no-optional-locks', 'status', '--porcelain', '--untracked-files=no')) {
    reportReview('観察継続（作業中の変更あり）', now);
    return;
  }
  if (!activity || activity === 'used') reviewExploration(run, env, impact, parent, main, now, functionId);
  const decision = activity === 'idle' ? '未使用の関数はアーカイブ候補（要確認）'
    : activity === 'unseen' ? '観察継続（変更後の利用記録なし）'
    : impact.comparison(parent, main, functionId).samples < min ? '観察継続（採用前後の標本不足）'
    : '維持（明確な悪化なし）';
  reportReview(decision, now);
}

export async function recoverAdoption(env: NodeJS.ProcessEnv) {
  const run = control();
  const pending = run?.get('pendingSmoke');
  if (!run || !pending) return;
  const { main } = await workspace(env);
  if (main !== pending) {
    run.set('pendingSmoke','');
    return '採用後の確認対象が現在の版と異なるため、作業中のファイルを保持しました。';
  }
  const result = await undoRevision(env, main, true, Date.now());
  if ((await workspace(env)).main !== pending) run.set('pendingSmoke','');
  return result;
}

// Only undo an exact recorded automatic change. Fast-forward to a new
// commit containing its parent's tree, never reset or stash operator work.
async function undoRevision(env: NodeJS.ProcessEnv, expected: string, immediate: boolean, now: number) {
  const run = control()!;
  const { dir, main, head, branch, read } = await workspace(env);
  const change = run.db.prepare('SELECT parent,fingerprint,task FROM changes WHERE sha=?').get(main);
  if (!change || main !== expected) throw new Error('Changed before rollback');
  const parent = String(change.parent);
  const ref = 'refs/heads/' + branch;
  if (head !== main || await read('symbolic-ref', '-q', 'HEAD') !== 'refs/heads/main' ||
      await read('for-each-ref', '--format=%(worktreepath)%(symref)', ref) ||
      await read('show', '-s', '--format=%P', main) !== parent ||
      await read('status', '--porcelain', '--untracked-files=no')) {
    reportReview('悪化を検知。未採用の提案または作業中の変更があるため自動復元を保留', now);
    return '悪化を検知。未採用の提案または作業中の変更があるため自動復元を保留しました。';
  }
  const tree = await read('rev-parse', parent + '^{tree}');
  if (!immediate) run.charge({ commits: 1 });
  const sha = await read('commit-tree', tree, '-p', main, '-m', 'Growth: automatic rollback ' + main.slice(0, 12));
  if (await read('rev-parse', 'HEAD') !== main || await read('symbolic-ref', 'HEAD') !== 'refs/heads/main') {
    throw new Error('Workspace changed before rollback');
  }
  await git(dir, ['merge', '--ff-only', '--no-overwrite-ignore', '--no-edit', sha]);
  reopenAfterRollback(run, main);
  noteReversion(run, env, main, now);
  remember(parent, String(change.fingerprint), change.task as Task, 'reverted');
  await git(dir, ['update-ref', '--no-deref', ref, sha, head]);
  if (env.GROWTH_PUSH === '1') run.set('pendingPush', sha);
  reportReview(immediate ? '採用後の確認に失敗し自動復元' : '悪化を検知し自動復元', now);
  return (immediate ? '採用後の動作確認に失敗し、直前の版を復元しました。' : '指標の悪化を検知し、直前の自動変更を復元しました。') + sha.slice(0, 12);
}
