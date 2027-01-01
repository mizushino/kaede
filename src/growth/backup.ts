import { growthTimezone } from '../core/growth_settings.js';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { databasePath, type Control } from './control.js';
import { isPaused } from './stop.js';
import { storageRoot } from '../core/workspace_paths.js';

function valid(file: string) {
  const checked = storageRoot(file, true);
  // SQLite considers a zero-byte file a valid, uninitialized database.
  if (fs.statSync(checked).size === 0) return false;
  const db = new DatabaseSync(checked, { readOnly: true });
  try {
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') return false;
    for (const table of ['state', 'usage', 'changes', 'attempts']) db.prepare('SELECT * FROM '+table+' LIMIT 1').get();
    return true;
  } finally { db.close(); }
}

// Keep the last complete snapshot until the replacement has passed quick_check.
export function backupControl(env: NodeJS.ProcessEnv, run: Control) {
  const file = databasePath(env) + '.backup';
  const temp = file + '.' + randomUUID();
  try {
    run.remaining();
    run.db.prepare('VACUUM INTO ?').run(temp);
    fs.chmodSync(temp, 0o600);
    if (!valid(temp)) throw new Error('Invalid snapshot');
    run.remaining();
    fs.renameSync(temp, file);
    run.set('backup', run.day());
  } finally { fs.rmSync(temp, { force: true }); }
}

// Explicit offline recovery only. Do not replace a healthy or active database.
export function recoverControl(env: NodeJS.ProcessEnv) {
  if (!isPaused(env)) throw new Error('先に growth pause で停止してください');
  const file = databasePath(env);
  const snapshot = file + '.backup';
  if (['-wal','-shm','-journal'].some(s => fs.existsSync(file+s))) throw new Error('DBの使用状態を確認してください');
  if (!valid(snapshot)) throw new Error('バックアップの検証に失敗しました');
  const exists = fs.existsSync(file);
  if (exists) {
    try {
      if (valid(file)) throw new Error('正常なDBは上書きできません');
    } catch (error) {
      if (![11,26].includes(Number((error as {errcode?:number}).errcode))) throw error;
    }
  }
  const temp = file + '.' + randomUUID();
  try {
    fs.copyFileSync(snapshot, temp, fs.constants.COPYFILE_EXCL);
    const db = new DatabaseSync(temp);
    try {
      db.exec("DELETE FROM state WHERE key IN ('trainingLease','pendingPush','backup')");
      // A snapshot may predate spending. Pause experiments and commits for the rest of the day.
      const day = new Intl.DateTimeFormat('sv-SE', { timeZone: growthTimezone(env) }).format(new Date());
      db.prepare("INSERT OR REPLACE INTO state VALUES ('recoveredDay', ?)").run(day);
    } finally { db.close(); }
    if (exists) fs.copyFileSync(file, file+'.damaged-'+randomUUID(), fs.constants.COPYFILE_EXCL);
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}
