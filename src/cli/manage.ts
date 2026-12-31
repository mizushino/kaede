import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import {
  assertAvailableWorkspace, validatePolicy,
} from '../core/config.js';
import { chatSettings } from '../core/customization.js';
import { areScheduleManagementToolsEnabled } from '../core/tool_features.js';
import { curiosityEnabled, loadGrowthConfig } from '../growth/runner.js';
import { git, initWorkspace } from '../growth/workspace.js';
import { workspaceSummary } from '../growth/health.js';
import { Cancelled, dialog, OperatorError, yesNo, type ConsoleIO } from './dialog.js';
import {
  copyAndHash, encodeSecrets, json, mkdir, read, readSettings, safePath, transaction, tree, write, type Paths, type Values,
} from './files.js';
import { configure } from './wizard.js';
import { cliLogin } from './login.js';

export function checkPaths(p: Paths, exclude?: string) {
  try {
    assertAvailableWorkspace(p.work, exclude, p.root);
    assertAvailableWorkspace(p.state, exclude, p.root, true);
    assertAvailableWorkspace(path.dirname(p.backups), exclude, p.root, true);
  } catch {
    throw new OperatorError('保存先が他の Bot と重複するか、安全に確認できません。');
  }
}

async function confirmStopped(io: ConsoleIO) {
  // Keep the explicit y/n confirmation for backup and restore.
  if (!await dialog({ ...io, select: undefined }, ask => yesNo(ask, '対象 Bot と関連する CLI を停止しましたか。続行しますか'))) {
    throw new Cancelled();
  }
}

function usesTemplate(file: string, policy: Values) {
  const name = file.split(path.sep).join('/');
  if (name.startsWith('prompts/schedules/')) return areScheduleManagementToolsEnabled(policy);
  const growth = loadGrowthConfig(policy);
  if (name.startsWith('knowledge/')) return growth.source;
  if (name === 'growth/interests.json') return growth.learning && curiosityEnabled(policy);
  if (name.startsWith('growth/')) return growth.learning;
  return true;
}

// For existing bots, only provision newly enabled features. User files always win.
function installTemplates(p: Paths, draft: string, policy: Values, previous?: Values) {
  const { files } = tree(p.template);
  if (files.some(f => /(^|[/\\])(\.env($|\.)|\.git([/\\]|$)|policy\.json$)/.test(f))) {
    throw new OperatorError('テンプレートに認証ファイル、管理設定または Git 履歴が含まれています。');
  }
  const added: string[] = [];
  for (const file of files) {
    if (!usesTemplate(file, policy) || (previous && usesTemplate(file, previous))) continue;
    if (existsSync(safePath(path.join(previous ? p.work : draft, file)))) continue;
    const target = path.join(draft, file);
    mkdir(path.dirname(target));
    copyAndHash(safePath(path.join(p.template, file)), target);
    added.push(file);
  }
  return added;
}

export async function saveWizard(io: ConsoleIO, root: string, name?: string) {
  const { p, policy, previous, secrets, config, personality, git: createRepo, repairs, checkSettings,
    saveChat, savePolicy, saveSecrets } = await configure(io, root, name);
  const editing = previous !== undefined;
  const recovery = 'repair-' + Date.now();
  let savedOriginal = false;
  await transaction(p, async (stage, move) => {
    checkPaths(p, editing ? p.id : undefined);
    if (!editing && existsSync(p.state)) {
      throw new OperatorError('同名の Bot または保存先が既にあります。');
    }
    const draft = path.join(stage, 'workspace');
    mkdir(draft);
    const templates = installTemplates(p, draft, policy, previous);
    if (!editing) {
      unlinkSync(path.join(draft, 'config.json'));
      unlinkSync(path.join(draft, 'personality.md'));
    }
    if (saveChat) {
      write(path.join(draft, 'config.json'), json(chatSettings.parse(config)));
      write(path.join(draft, 'personality.md'), personality);
    }
    if (savePolicy) write(path.join(stage, 'policy.json'), json(validatePolicy(policy)));
    if (saveSecrets) write(path.join(stage, '.env'), encodeSecrets(secrets));
    if (createRepo) {
      await initWorkspace({ WORKSPACE_DIR: draft, AGENT_NAME: p.id }, 'local');
      // Only new workspaces receive an initial template commit. Existing files
      // are never included when enabling Git for an existing bot.
      if (!editing) {
        await git(draft, ['--literal-pathspecs', 'add', '--', ...templates]);
        await git(draft, ['commit', '-qm', 'Install Kaede workspace templates']);
        await git(draft, ['branch', '-f', 'growth/' + p.id, 'HEAD']);
      }
    }
    if (!editing) move(draft, p.work);
    else {
      checkSettings!();
      if (createRepo) move(path.join(draft, '.git'), path.join(p.work, '.git'));
      for (const file of templates) move(path.join(draft, file), path.join(p.work, file));
      for (const file of repairs) {
        const original = safePath(path.join(p.work, file));
        if (!existsSync(original)) continue;
        move(original, path.join(p.backups, recovery, file));
        savedOriginal = true;
      }
      if (saveChat) {
        for (const f of ['config.json', 'personality.md']) move(path.join(draft, f), path.join(p.work, f), true);
      }
    }
    if (saveSecrets) move(path.join(stage, '.env'), path.join(p.state, '.env'), editing);
    if (savePolicy) move(path.join(stage, 'policy.json'), path.join(p.state, 'policy.json'), editing);
  });
  if (savedOriginal) io.print('修復前の原本を .kaede/.backups/' + p.id + '/' + recovery + '/ に保管しました。');
  io.print('設定を保存しました。');
  if (cliLogin({ ...policy, ...secrets })) io.print('CLI の初回ログインは npm run login -- ' + p.id);
  if (loadGrowthConfig(policy).source) {
    try {
      const { summary } = await workspaceSummary({ ...policy, AGENT_NAME: p.id, WORKSPACE_DIR: p.work });
      io.print(summary);
    } catch {
      io.print('⚠️ 自己改修の対象を確認できません。npm run doctor -- ' + p.id + ' で Git 履歴を確認してください。');
    }
  }
  io.print('起動するには AGENT=' + p.id + ' npm start');
  if (policy.GROWTH_REPOSITORY) io.print('接続先と全履歴を確認し、管理者が growth connect で接続してください。');
}

// Snapshots include private operator settings and the workspace, but never
// login caches, learning records, runtime databases or temporary downloads.
const snapshotId = /^\d{8}T\d{9}Z$/;
function snapshot(p: Paths, stage: string, move: (from: string, to: string) => void) {
  const when = new Date().toISOString().replace(/[-:.]/g, '');
  const dir = path.join(stage, 'snapshot');
  const data = path.join(dir, 'data');
  mkdir(data);
  for (const f of ['.env', 'policy.json']) write(path.join(data, f), read(path.join(p.state, f)));
  tree(p.work, path.join(data, 'workspace'));
  write(path.join(dir, 'manifest.json'), json({ bot: p.id, digest: tree(data).digest }));
  move(dir, path.join(p.backups, when));
  return when;
}

export async function backup(io: ConsoleIO, p: Paths) {
  checkPaths(p, p.id);
  await transaction(p, async (stage, move) => {
    const id = snapshot(p, stage, move);
    io.print('認証情報を含むバックアップを保存しました。.kaede/.backups/' + p.id + '/' + id);
  });
}

export async function restore(io: ConsoleIO, p: Paths, version?: string) {
  checkPaths(p, p.id);
  const id = version ?? readdirSync(safePath(p.backups)).filter(v => snapshotId.test(v)).sort().at(-1);
  if (!id || !snapshotId.test(id)) throw new OperatorError('バックアップの識別子を確認してください。');
  io.print(id + ' の設定、認証情報、ワークスペース（Git 履歴を含む）を復元します。');
  await confirmStopped(io);
  await transaction(p, async (stage, move) => {
    const from = path.join(p.backups, id);
    const manifest = JSON.parse(read(path.join(from, 'manifest.json')));
    const draft = path.join(stage, 'restore');
    if (manifest.bot !== p.id || tree(path.join(from, 'data'), draft).digest !== manifest.digest) {
      throw new OperatorError('バックアップの整合性を確認できません。');
    }
    readSettings(draft);
    chatSettings.parse(JSON.parse(read(path.join(draft, 'workspace', 'config.json'))));
    const originals = ['.env', 'policy.json'].map(name => path.join(p.state, name));
    if (existsSync(p.work) && originals.every(f => existsSync(f))) {
      snapshot(p, stage, move);
    } else if (existsSync(p.work) || originals.some(f => existsSync(f))) {
      // Keep incomplete pre-restore data, but never select it for automatic restore.
      const partial = path.join(stage, 'incomplete');
      mkdir(partial);
      for (const file of originals) if (existsSync(file)) write(path.join(partial, path.basename(file)), read(file));
      if (existsSync(p.work)) tree(p.work, path.join(partial, 'workspace'));
      move(partial, path.join(p.backups, 'incomplete-' + Date.now()));
    }
    for (const f of ['.env', 'policy.json']) move(path.join(draft, f), path.join(p.state, f), true);
    move(path.join(draft, 'workspace'), p.work, true);
  });
  io.print('復元しました。ログイン状態と学習履歴は変更していません。');
}
