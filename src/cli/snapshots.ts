import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { hasDiscordToken } from '../core/config.js';
import { readConversation } from '../core/customization.js';
import { OperatorError, type ConsoleIO } from './dialog.js';
import { copyAndHash, json, mkdir, read, readSettings, safePath, tree, write, type Paths } from './files.js';

const snapshotId = /^\d{8}T\d{9}Z$/;
const settings = ['.env', 'policy.json'];

// Publication and restore must agree about which generations can be used.
function restorable(data: string) {
  try {
    const { secrets } = readSettings(data);
    if (!hasDiscordToken(secrets.DISCORD_BOT_TOKEN)) return false;
  } catch (error) {
    // A transient I/O failure must not select a different backup.
    const code = (error as NodeJS.ErrnoException).code;
    if (code && code !== 'ENOENT') throw error;
    return false;
  }
  return !readConversation(path.join(data, 'workspace'), { requiredOnly: true, throwOnReadError: true }).issues.length;
}

function verify(p: Paths, id: string, destination?: string) {
  const from = path.join(p.backups, id);
  const manifest = JSON.parse(read(path.join(from, 'manifest.json')));
  if (manifest.bot !== p.id || tree(path.join(from, 'data'), destination).digest !== manifest.digest) {
    throw new OperatorError('バックアップの整合性を確認できません。');
  }
}

export function selectSnapshot(p: Paths, print: ConsoleIO['print'], version?: string) {
  if (version !== undefined) {
    if (!snapshotId.test(version)) throw new OperatorError('バックアップの識別子を確認してください。');
    return version;
  }
  const names = readdirSync(safePath(p.backups)).filter(v => snapshotId.test(v)).sort().reverse();
  for (const id of names) {
    if (restorable(path.join(p.backups, id, 'data'))) return id;
    // Older releases could save broken settings under a regular timestamp.
    // Never silently fall back on a damaged or modified copy.
    verify(p, id);
    print('⚠️ ' + id + ' は保存時の設定が無効なため、復元候補から外しました。');
  }
  throw new OperatorError('復元できるバックアップがありません。');
}

export function stageRestore(p: Paths, id: string, stage: string) {
  const draft = path.join(stage, 'restore');
  verify(p, id, draft);
  if (!restorable(draft)) throw new OperatorError('この世代の設定は復元できません。別の世代を指定してください。');
  return draft;
}

// Only copy operator settings and the workspace. Leave login caches, learning
// records, runtime databases and temporary downloads untouched.
export function snapshot(p: Paths, stage: string, move: (from: string, to: string) => void) {
  const when = new Date().toISOString().replace(/[-:.]/g, '');
  const dir = path.join(stage, 'snapshot');
  const data = path.join(dir, 'data');
  mkdir(data);
  for (const name of settings) {
    const file = safePath(path.join(p.state, name));
    if (existsSync(file)) copyAndHash(file, path.join(data, name));
  }
  if (existsSync(safePath(p.work))) tree(p.work, path.join(data, 'workspace'));
  if (!restorable(data)) {
    if (!readdirSync(data).length) return;
    const id = 'incomplete-' + when;
    move(data, path.join(p.backups, id));
    return { id, complete: false };
  }
  write(path.join(dir, 'manifest.json'), json({ bot: p.id, digest: tree(data).digest }));
  move(dir, path.join(p.backups, when));
  return { id: when, complete: true };
}
