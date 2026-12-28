import { advanceProject } from './project.js';
import { growthPolicy } from './materials.js';
import { trackExploration } from './curiosity.js';
import { BudgetExceeded, control, withControl } from './control.js';
import { urgent, weeklyGoal, week } from './strategy.js';
import { audit } from './maintenance.js';
import { WorkspaceImpact } from './outcomes.js';
import type { Evidence } from './model.js';
import { curiosityEnabled } from './runner.js';
import { git, publishWorkspace, workspace } from './workspace.js';
import { snapshot, buildTree } from './snapshot.js';
import { propose, type Options } from './proposal.js';
import { compete } from './verification.js';
import { archiveProposal } from './archive.js';
import { applyCandidate, selectCandidate } from './adoption.js';
import { automaticRollback, recoverAdoption } from './rollback.js';

export { automaticRollback };

export async function inspectWorkspace(env: NodeJS.ProcessEnv) {
  const { dir, read, main, head } = await workspace(env);
  const base = await read('merge-base', main, head) === head ? main : head;
  return audit(env, dir, (await snapshot(dir, base)).sources, Date.now());
}

export async function evolveSource(env: NodeJS.ProcessEnv, evidence: Evidence, options: Options = {}) {
  const { dir, branch, repo, head, main, read } = await workspace(env);
  const run = control();
  if (run && !run.available('commits')) throw new BudgetExceeded('commits');
  const push = env.GROWTH_PUSH === '1';
  if (push && (!repo || await read('config', '--local', 'growth.repository') !== repo)) throw new Error('Unverified push destination');
  const ref = 'refs/heads/' + branch;
  const checkBranch = async () => {
    if (await read('for-each-ref', '--format=%(worktreepath)%(symref)', ref)) throw new Error('Growth branch in use');
  };
  await checkBranch();
  const common = await read('merge-base', main, head);
  if (common !== head && common !== main) throw new Error('Reconcile divergent workspace branches first');
  const base = common === head ? main : head;
  let tree: string;
  let title = 'Growth: improve workspace';
  let comparison = '', fingerprint = '';
  let smoke: (() => Promise<boolean>) | undefined;
  if (run?.get('pendingSmoke')) throw new Error('Pending adoption check');
  const task = options.task ?? 'owner';
  const track = (sha?: string) => {
    if (!run || options.revert || options.move) return;
    const topic = options.project?.topic ?? options.priority?.topic;
    if (options.exploration || topic) trackExploration(run, env, options.now ?? Date.now(), task, topic, sha);
  };
  if (options.revert) {
    if (base !== head || await read('log', '-1', '--format=%s', head) !== title) throw new Error('No growth commit to revert');
    tree = await read('rev-parse', head + '^^{tree}');
    title = 'Growth: revert ' + head.slice(0, 12);
  } else {
    const current = await snapshot(dir, base);
    const { sources, modes } = current;
    const auditResult = audit(env, dir, sources, Date.now());
    const maintenance = '整理候補　重複 ' + auditResult.duplicates.length + ' 組・未使用候補 ' +
      auditResult.idle.length + ' 件・再確認 ' + auditResult.review.length + ' 件';
    const move = await archiveProposal(dir, main, current, auditResult, options);
    if (move) {
      tree = move.tree;
      fingerprint = move.fingerprint;
      comparison = maintenance + move.summary;
    } else {
      const edits = await propose(env, sources, evidence, auditResult, options);
      if (!edits) {
        track();
        options.project?.finish();
        return options.task ? maintenance + '\nワークスペース変更なし' : 'ワークスペース変更なし';
      }
      const result = await compete(dir, current, edits, options, env);
      const { results, tests } = result;
      const selected = await selectCandidate(env, dir, current, results, tests, main, options);
      const { winner } = selected;
      smoke = selected.smoke;
      fingerprint = winner.fingerprint;
      comparison = maintenance + '\n' + result.summary(winner);
      tree = await buildTree(dir, base, modes, new Map([[winner.edit.file, winner.content], ...tests]));
    }
  }
  await checkBranch();
  if (await read('rev-parse', 'refs/heads/main') !== main) throw new Error('Workspace changed during verification');
  run?.charge({ commits: 1 });
  const sha = await read('commit-tree', tree, '-p', base, '-m', title);
  if (fingerprint) run?.db.prepare('INSERT OR REPLACE INTO changes VALUES (?,?,?,?)').run(sha, base, fingerprint, task);
  await git(dir, ['update-ref', '--no-deref', ref, sha, head]);
  track(sha);
  if (options.revert) {
    // Operator reversions are permanent too, without attributing them to a
    // measured regression or copying the patch into the control database.
    run?.db.prepare('INSERT OR IGNORE INTO reverted SELECT fingerprint FROM changes WHERE sha=?').run(base);
    run?.set('reversal/' + sha, base);
  }
  options.project?.finish(sha);
  let status = options.revert ? '' : await applyCandidate(env, sha, base, smoke);
  if (status === false) return await recoverAdoption(env) ?? '採用後の確認に失敗しました。';
  if (push) {
    try { await publishWorkspace(env); }
    catch {
      run?.set('pendingPush', sha);
      status += '（ローカル保存済み・送信保留）';
    }
  }
  return [comparison, 'ワークスペース' + (options.revert ? '取り消し ' : '変更案 ') + sha.slice(0, 12) + status].filter(Boolean).join('\n');
}

export async function runWorkspaceCycle(env: NodeJS.ProcessEnv, evidence: Evidence, now = Date.now(),
  impact = new WorkspaceImpact(), deferEvidence?: () => void) {
  return withControl(env, async run => {
    const goal = weeklyGoal(run, env, impact.recent, now);
    const rollback = await recoverAdoption(env) ?? await automaticRollback(env, impact, now);
    if (rollback) {
      // Recovery uses deployment history only. The new batch has not been
      // evaluated, even when the rollback itself completed successfully.
      if (Object.values(evidence).some(Boolean)) deferEvidence?.();
      return goal.report + '\n' + rollback;
    }
    let sync = '';
    if (env.GROWTH_PUSH === '1' && run.get('pendingPush')) {
      try {
        await publishWorkspace(env);
        run.set('pendingPush', '');
      } catch { sync = '送信保留中\n'; }
    }
    const header = sync + goal.report + '\n';
    const priority = curiosityEnabled(env) && goal.task !== 'owner'
      ? impact.questions.ranked(growthPolicy(env), run, now).find(q => urgent(evidence) || !q.paused) : undefined;
    const project = await advanceProject(env, run, impact, now, async () => {
      const { dir,main } = await workspace(env);
      return (await snapshot(dir, main)).sources;
    }, undefined, urgent(evidence));
    if (urgent(evidence)) return header + await evolveSource(env, evidence, { task: goal.task, priority, now });
    if (project) {
      const result = await evolveSource(env, evidence, { task: goal.task, project, now });
      run.set('explored', String(now));
      return header + result;
    }
    const current = JSON.parse(run.get('project') || 'null');
    if (curiosityEnabled(env) && env.GROWTH_PROJECTS_ENABLED !== '0' && current && current.stage !== 'done') {
      return header + '開発計画を継続中';
    }
    if (!curiosityEnabled(env)) return header + '新たな改善課題なし';
    if (goal.task === 'rest') return header + '探索候補は休止期間中です。';
    const last = Number(run.get('explored'));
    if (now - last < week) return header + '次の自主探索まで待機中';
    const result = await evolveSource(env, evidence, {
      task: goal.task, exploration: goal.objective, now,
      priority: env.GROWTH_PROJECTS_ENABLED === '0' && priority && priority.score > 0 ? priority : undefined,
    });
    run.set('explored', String(now));
    return header + '自主探索　' + goal.objective + '\n' + result;
  });
}
