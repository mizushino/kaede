import { botPaths } from '../core/config.js';
import { validateGrowthMaterials } from './materials.js';
import { acceptanceRules } from './review.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, statfs, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { validate } from 'node-cron';
import { Control, control, operationSignal } from './control.js';
import { isPaused } from './stop.js';
import { loadGrowthConfig } from './runner.js';
import { workspace } from './workspace.js';
import { storageRoot } from '../core/workspace_paths.js';

const execute = promisify(execFile);

export async function diagnosis(env: NodeJS.ProcessEnv) {
  const rows: string[] = [];
  const config = loadGrowthConfig(env);
  async function inspect(name: string, fn: () => Promise<string | void>) {
    try {
      const detail = await fn();
      rows.push('✅ ' + name + (detail ? '　' + detail : ''));
    } catch {
      // No raw exceptions, host paths, remotes, credentials or source content.
      rows.push('⚠️ ' + name + 'を確認してください');
    }
  }
  await inspect('スケジュール', async () => {
    if (config.cron && !validate(config.cron)) throw new Error();
    new Intl.DateTimeFormat('ja', { timeZone: config.timezone });
    return isPaused(env) ? '一時停止中' : !config.learning ? '無効' : config.cron ? '有効' : '手動のみ';
  });
  await inspect('ワークスペースの学習設定と追加教材', async () => validateGrowthMaterials(env));
  const writable = async (dir: string) => {
    const stat = await statfs(dir);
    if (stat.bavail * stat.bsize < 100 * 1024 * 1024) throw new Error();
    const test = await mkdtemp(path.join(dir, '.growth-probe-'));
    await rm(test, { recursive: true });
  };
  await inspect('学習データの保存先と空き容量', async () => {
    const dir = storageRoot(botPaths(env).config, true);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writable(dir);
  });
  await inspect('学習DBと予算', async () => {
    const run = control() ?? new Control(env);
    try {
      if (run.db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error();
      return '本日残り AI ' + run.available('calls') + '回・実験 ' + run.available('experiments') +
        '件・コミット ' + run.available('commits') + '件' +
        (env.GROWTH_MAX_TOKENS ? '・' + run.available('tokens') + 'トークン' : '') +
        (env.GROWTH_MAX_COST_USD ? '・推定 $' + (run.available('micros') / 1e6).toFixed(6) : '') +
        (run.get('backup') ? '　最終バックアップ ' + run.get('backup') : '') +
        (run.get('recoveredDay') === run.day() ? '　復旧当日は消費停止中' : '') +
        (run.get('pendingSmoke') ? '　採用後の再確認が必要です' : '');
    } finally { if (!control()) run.db.close(); }
  });
  if (env.GROWTH_SOURCE_ENABLED === '1') {
    if (env.GROWTH_AUTO_APPLY === '1') await inspect('自動採用の合格条件', async () => {
      if (!Object.keys(acceptanceRules(env)).length) throw new Error();
    });
    await inspect('ワークスペースとGit履歴', async () => {
      const { dir, head, main, read } = await workspace(env);
      if (![main, head].includes(await read('merge-base', main, head))) throw new Error();
      await writable(path.join(dir, '.git'));
      return await read('status', '--porcelain', '--untracked-files=no') ? '未コミットの作業あり' : '正常';
    });
    await inspect('Dockerと検証用イメージ', async () => {
      await execute('docker', ['image', 'inspect', 'node:24-bookworm', '--format', '{{.Id}}'], { timeout: 5000, signal: operationSignal(5000) });
    });
  }
  return rows.join('\n');
}
