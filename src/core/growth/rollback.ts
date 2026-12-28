import { control, limit } from './control.js';
import { remember, type Task } from './strategy.js';
import { git, workspace } from './workspace.js';
import type { WorkspaceImpact } from './outcomes.js';

// Only undo an exact recorded automatic change. Fast-forward to a new
// commit containing its parent's tree, never reset or stash operator work.
export async function automaticRollback(env: NodeJS.ProcessEnv, impact: WorkspaceImpact) {
  const run = control();
  if (!run || !/^(1|true|yes|on|enabled)$/i.test(env.GROWTH_AUTO_ROLLBACK?.trim() || '1')) return;
  const { main } = await workspace(env);
  const change = run.db.prepare('SELECT parent,fingerprint,task FROM changes WHERE sha=?').get(main);
  if (!change) return;
  const parent = String(change.parent);
  const min = Math.max(10, limit(env.GROWTH_ROLLBACK_MIN_SAMPLES, 20));
  const drop = Math.max(10, limit(env.GROWTH_ROLLBACK_DROP_PERCENT, 20, 100)) / 100;
  if (!impact.regression(parent, main, min, drop)) return;
  return undoRevision(env,main,false);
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
  const result = await undoRevision(env,main,true);
  if ((await workspace(env)).main !== pending) run.set('pendingSmoke','');
  return result;
}

async function undoRevision(env: NodeJS.ProcessEnv, expected: string, immediate: boolean) {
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
    return '悪化を検知。未採用の提案または作業中の変更があるため自動復元を保留しました。';
  }
  const tree = await read('rev-parse', parent + '^{tree}');
  if (!immediate) run.charge({ commits: 1 });
  const sha = await read('commit-tree', tree, '-p', main, '-m', 'Growth: automatic rollback ' + main.slice(0, 12));
  if (await read('rev-parse', 'HEAD') !== main || await read('symbolic-ref', 'HEAD') !== 'refs/heads/main') {
    throw new Error('Workspace changed before rollback');
  }
  await git(dir, ['merge', '--ff-only', '--no-overwrite-ignore', '--no-edit', sha]);
  remember(parent, String(change.fingerprint), change.task as Task, 'reverted');
  await git(dir, ['update-ref', '--no-deref', ref, sha, head]);
  if (env.GROWTH_PUSH === '1') run.set('pendingPush', sha);
  return (immediate ? '採用後の動作確認に失敗し、直前の版を復元しました。' : '指標の悪化を検知し、直前の自動変更を復元しました。') + sha.slice(0, 12);
}
