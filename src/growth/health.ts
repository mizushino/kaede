import { botPaths } from '../core/config.js';
import { validateGrowthMaterials } from './materials.js';
import { checkDiscordSkills } from './discord_skills.js';
import { acceptanceRules } from './review.js';
import { checkInSandbox } from './verification.js';
import { mkdir, statfs, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { validate } from 'node-cron';
import { Control, control, pricing, RecoveryRequired } from './control.js';
import { isPaused } from './stop.js';
import { loadGrowthConfig } from './runner.js';
import { archiveDir } from './maintenance.js';
import { snapshot, writeFile } from './snapshot.js';
import { git, workspace } from './workspace.js';
import { storageRoot } from '../core/workspace_paths.js';

// Match the proposal base and filtering. Only counts may reach Discord or the CLI.
export async function workspaceSummary(env: NodeJS.ProcessEnv, detailed = true) {
  const { dir, head, main, read } = await workspace(env);
  const common = await read('merge-base', main, head);
  if (common !== main && common !== head) throw new Error('Divergent workspace history');
  // The automatic daily check only uses errors. Avoid reading every blob twice.
  if (!detailed) return { dir, summary: '' };
  const { sources } = await snapshot(dir, common === head ? main : head);
  const count = Object.keys(sources).filter(name => !name.startsWith(archiveDir)).length;
  const status = await git(dir, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']);
  const changes = status.split('\0').filter(Boolean);
  const untracked = changes.filter(item => item.startsWith('?? ')).length;
  const modified = changes.length - untracked;
  const summary = '自己改修の対象 ' + count + '件・未追跡 ' + untracked + '件・追跡中の未コミット ' + modified + '件';
  const advice = !count || changes.length
    ? '\nワークスペースで git status --short を確認し、個人情報や認証情報を含まないファイルだけを選んで main にコミットしてください。'
    : '';
  return { dir, summary: summary + advice };
}

export async function diagnosis(env: NodeJS.ProcessEnv) {
  const rows: string[] = [];
  const config = loadGrowthConfig(env);
  async function inspect(name: string, fn: () => Promise<string | void>) {
    try {
      const detail = await fn();
      rows.push('✅ ' + name + (detail ? '　' + detail : ''));
    } catch (error) {
      // No raw exceptions, host paths, remotes, credentials or source content.
      rows.push('⚠️ ' + (error instanceof RecoveryRequired ? error.message : name + 'を確認してください'));
    }
  }
  await inspect('スケジュール', async () => {
    if (config.cron && !validate(config.cron)) throw new Error();
    new Intl.DateTimeFormat('ja', { timeZone: config.timezone });
    return isPaused(env) ? '一時停止中' : !config.learning ? '無効' : config.cron ? '有効' : '手動のみ';
  });
  await inspect('ワークスペースの学習設定と追加教材', async () => {
    validateGrowthMaterials(env);
    const checked = await checkDiscordSkills(env);
    if (checked.length) return 'Discord 模擬検証 ' + checked.join('、');
  });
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
  await inspect('学習DBと実行上限', async () => {
    const run = control() ?? new Control(env);
    try {
      if (run.db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error();
      pricing(env);
      return (run.get('recoveredDay') === run.day() ? '復旧当日は実験とコミットを停止中' :
        '本日残り 実験 ' + run.available('experiments') + '件・コミット ' + run.available('commits') + '件') +
        (run.get('backup') ? '　最終バックアップ ' + run.get('backup') : '') +
        (run.get('pendingSmoke') ? '　採用後の再確認が必要です' : '');
    } finally { if (!control()) run.db.close(); }
  });
  if (env.GROWTH_SOURCE_ENABLED === '1') {
    if (env.GROWTH_AUTO_APPLY === '1') await inspect('自動採用の合格条件', async () => {
      if (!Object.keys(acceptanceRules(env)).length) throw new Error();
    });
    await inspect('ワークスペースとGit履歴', async () => {
      const { dir, summary } = await workspaceSummary(env, !control());
      await writable(path.join(dir, '.git'));
      return summary;
    });
    await inspect('自己改修の隔離テスト環境', async () => {
      // Exercise the real launcher with a fixed fixture, never a live workspace file.
      const dir = await mkdtemp(path.join(storageRoot(botPaths(env).config, true), '.growth-test-'));
      try {
        const file = 'tests/probe.test.ts';
        await writeFile(dir, file, [
          "import assert from 'node:assert/strict';",
          "const canWrite: boolean = process.permission.has('fs.write');",
          "assert.equal(canWrite, false);",
          "assert.equal(process.permission.has('child'), false);",
        ].join('\n'));
        if (!await checkInSandbox(dir, file, 5000)) throw new Error();
        return 'Node.js ' + process.versions.node + ' / Landlock / seccomp';
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
  return rows.join('\n');
}
