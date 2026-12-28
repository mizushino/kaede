import fs from 'node:fs/promises';
import path from 'node:path';
import { control, retry } from './control.js';
import { acceptance, adopt } from './review.js';
import { remember } from './strategy.js';
import { validatePath, writeFile, type Snapshot } from './snapshot.js';
import { checkInContainer, type Candidate } from './verification.js';
import type { Options } from './proposal.js';

// Choose only among candidates that already passed the shared regression suite.
// Review-only changes are still recorded even when none pass the owner checks.
export async function selectCandidate(env: NodeJS.ProcessEnv, dir: string, current: Snapshot,
  results: Candidate[], tests: Map<string, string>, main: string, options: Options) {
  const { base, sources, modes } = current;
  const task = options.task ?? 'owner';
  let smoke: (() => Promise<boolean>) | undefined;
  let winner = results[0];
  const selected = winner.edit.file;
  if (base === main && modes.get(selected) === '100644') {
    // Keep the configured ranking among eligible candidates. A shorter,
    // overfitted patch must not hide a correct runner-up.
    for (const candidate of results) {
      const rule = acceptance(env, selected, sources[selected], candidate.content, [...tests.values()]);
      if (!rule) continue;
      if (rule.kind === 'function') {
        const work = await fs.mkdtemp(path.join(dir, '.git', 'growth-owner-'));
        try {
          const check = options.check ?? checkInContainer;
          const harness = 'tests/acceptance.test.ts';
          const before = path.join(work, 'before');
          const after = path.join(work, 'after');
          for (const folder of [before, after]) await writeFile(folder, harness, rule.harness);
          await writeFile(before, selected, sources[selected]);
          await writeFile(after, selected, candidate.content);
          if (await retry(() => check(before, harness))) break;
          if (!await retry(() => check(after, harness))) {
            remember(base, candidate.fingerprint, task, 'ownerCheck');
            continue;
          }
        } finally {
          await fs.rm(work, { recursive: true, force: true });
        }
      }
      winner = candidate;
      // Read back the actual checkout. Never execute deployed code on the host.
      smoke = async () => {
        await validatePath(dir, selected);
        const live = await fs.readFile(path.join(dir,selected), 'utf8');
        if (live !== candidate.content) return false;
        if (rule.kind === 'document') return true;
        const work = await fs.mkdtemp(path.join(dir, '.git', 'growth-smoke-'));
        try {
          const app = path.join(work,'app');
          const test = 'tests/acceptance.test.ts';
          await writeFile(app, selected, live);
          await writeFile(app, test, rule.harness);
          const check = options.check ?? checkInContainer;
          return await retry(() => check(app, test));
        } finally { await fs.rm(work,{ recursive: true, force: true }); }
      };
      break;
    }
  }
  return { winner, smoke };
}

export async function applyCandidate(env: NodeJS.ProcessEnv, sha: string, base: string, smoke?: () => Promise<boolean>) {
  const run = control();
  if (env.GROWTH_AUTO_APPLY !== '1') return '';
  if (!run || !smoke || !run.available('commits')) return '（レビュー待ち）';
  // Reserve enough budget to recover from a failed or interrupted smoke test.
  const day = run.charge({ commits: 1 });
  run.set('pendingSmoke', sha);
  const applied = await adopt(env, sha, base);
  if (applied) {
    const ok = await smoke().catch(() => false);
    run.remaining();
    if (!ok) return false;
  }
  run.set('pendingSmoke', '');
  run.adjust(day, { commits: -1 });
  return applied ? '（独立検証後に自動採用・採用後確認済み）' : '（レビュー待ち）';
}
