import fs from 'node:fs/promises';
import path from 'node:path';
import { control, retry } from './control.js';
import { digest, recordAction, previouslyFailed, remember } from './strategy.js';
import { archiveDir, type audit } from './maintenance.js';
import { validatePath, writeFile, buildTree, type Snapshot } from './snapshot.js';
import { checkInContainer } from './verification.js';
import type { Options } from './proposal.js';

export async function archiveProposal(dir: string, main: string, current: Snapshot,
  auditResult: ReturnType<typeof audit>, options: Options) {
  const { base, sources, modes } = current;
  const task = options.task ?? 'owner';
  const run = control();
  let fingerprint = '';
  // Never infer that an old file alone is dispensable. Only byte-identical,
  // stale, unreferenced duplicates qualify for an automatic review proposal.
  const redundant = options.exploration && task === 'simplify' && auditResult.duplicates.flatMap(pair =>
    [...pair].reverse()).find(file => auditResult.idle.includes(file) &&
      !Object.entries(sources).some(([other, text]) => other !== file && text.includes(path.parse(file).name)));
  const move = options.move ?? (redundant ? { file: redundant, restore: false } : undefined);
  if (!move) return;
  const { file, restore } = move;
  const archive = archiveDir + file + '.archived';
  const [from, to] = restore ? [archive, file] : [file, archive];
  if (file.startsWith(archiveDir) || sources[from] === undefined || modes.has(to)) throw new Error('Invalid archive operation');
  await validatePath(dir, to, !restore || base === main);
  if (restore && base !== main) {
    const live = await fs.readFile(path.join(dir, to), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (live !== null && live !== sources[from]) throw new Error('Restore would overwrite local edits');
  }
  if (!options.move) {
    run?.charge({ experiments: 1 });
    fingerprint = digest(JSON.stringify(['archive', file, sources[from]]));
    if (previouslyFailed(base, fingerprint)) throw new Error('Archive previously reverted');
    recordAction(fingerprint, 'archive');
    if (Object.keys(sources).length !== modes.size) throw new Error('Incomplete test snapshot');
    const check = options.check ?? checkInContainer;
    const work = await fs.mkdtemp(path.join(dir, '.git', 'growth-maintenance-'));
    try {
      const candidate = path.join(work, 'candidate');
      for (const [name, text] of Object.entries(sources)) {
        if (!name.startsWith(archiveDir)) await writeFile(candidate, name, text);
      }
      if (!await retry(() => check(candidate))) throw new Error('Baseline failed');
      await fs.unlink(path.join(candidate, file));
      if (!await retry(() => check(candidate))) {
        remember(base, fingerprint, task, 'regression');
        throw new Error('Candidate failed');
      }
    } finally {
      await fs.rm(work, { recursive: true, force: true });
    }
  }
  const tree = await buildTree(dir, base, modes, new Map([[to, sources[from]]]), from);
  if (fingerprint) remember(base, fingerprint, task, 'passed');
  return { tree, fingerprint, summary: restore ? '・復元案' : '・アーカイブ案' };
}
