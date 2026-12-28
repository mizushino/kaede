import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { storageRoot } from './workspace_paths.js';

// Hold SQLite's OS lock on a stable, empty file. Never unlink it, steal a
// lock by age or reuse a directory left by an older process. Closing the
// connection or terminating the process releases the lock.
export function acquireFileLock(file: string) {
  const target = storageRoot(file, true);
  const info = lstatSync(target, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.size)) throw new Error('Unexpected lock file');
  // We never write database pages or use on-disk journals.
  for (const suffix of ['-journal', '-wal', '-shm']) {
    if (lstatSync(target + suffix, { throwIfNoEntry: false })) throw new Error('Unexpected lock journal');
  }
  const db = new DatabaseSync(target, { timeout: 0 });
  try {
    db.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    return () => db.close();
  } catch (error) {
    db.close();
    throw error;
  }
}
