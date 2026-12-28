import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import {
  assertAvailableWorkspace, botPaths, isSecretKey, listBots, overlaps, resolveBotEnv, validatePolicy,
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

export function checkPaths(p: Paths, exclude?: string) {
  try {
    assertAvailableWorkspace(p.work, exclude, p.root);
    assertAvailableWorkspace(p.state, exclude, p.root, true);
    assertAvailableWorkspace(path.dirname(p.backups), exclude, p.root, true);
  } catch {
    throw new OperatorError('保存先が他の Bot と重複するか、安全に確認できません。旧 workspace/ は先に migrate --relocate-root で移行してください。');
  }
}

async function confirmStopped(io: ConsoleIO) {
  if (!await dialog(io, ask => yesNo(ask, '対象 Bot と関連する CLI を停止しましたか。続行しますか'))) {
    throw new Cancelled();
  }
}

function writeSettings(stage: string, policy: Values, secrets: Values) {
  write(path.join(stage, 'policy.json'), json(validatePolicy(policy)));
  write(path.join(stage, '.env'), encodeSecrets(secrets));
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

// Only provision newly enabled features during setup. User files always win.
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

export async function saveWizard(io: ConsoleIO, root: string, name: string | undefined, setup: boolean) {
  const { p, policy, previous, secrets, config, personality, git: createRepo, repairs, checkSettings } = await configure(io, root, name, setup);
  const recovery = 'repair-' + Date.now();
  let savedOriginal = false;
  await transaction(p, async (stage, move) => {
    checkPaths(p, setup ? p.id : undefined);
    if (!setup && (existsSync(p.state) || listBots(root).includes(p.id))) {
      throw new OperatorError('同名の Bot または保存先が既にあります。');
    }
    const draft = path.join(stage, 'workspace');
    mkdir(draft);
    const templates = installTemplates(p, draft, policy, previous);
    if (!setup) {
      unlinkSync(path.join(draft, 'config.json'));
      unlinkSync(path.join(draft, 'personality.md'));
    }
    write(path.join(draft, 'config.json'), json(chatSettings.parse(config)));
    write(path.join(draft, 'personality.md'), personality);
    writeSettings(stage, policy, secrets);
    if (createRepo) {
      await initWorkspace({ WORKSPACE_DIR: draft, AGENT_NAME: p.id }, 'local');
      // Only new workspaces receive an initial template commit. Existing files
      // are never included, even when the operator enables Git during setup.
      if (!setup) {
        await git(draft, ['--literal-pathspecs', 'add', '--', ...templates]);
        await git(draft, ['commit', '-qm', 'Install Kaede workspace templates']);
        await git(draft, ['branch', '-f', 'growth/' + p.id, 'HEAD']);
      }
    }
    if (!setup) move(draft, p.work);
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
      for (const f of ['config.json', 'personality.md']) move(path.join(draft, f), path.join(p.work, f), true);
    }
    for (const f of ['.env', 'policy.json']) move(path.join(stage, f), path.join(p.state, f), setup);
  });
  if (savedOriginal) io.print('修復前の原本を .kaede/.backups/' + p.id + '/' + recovery + '/ に保管しました。');
  io.print('設定を保存しました。CLI ログイン先を確認するには AGENT=' + p.id + ' npm run growth -- home');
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

function legacySettings(p: Paths, agent: string) {
  const env = resolveBotEnv(agent, {}, p.root);
  const paths = botPaths(env, p.root);
  if ((env.AGENT_NAME || 'agent') !== p.id || paths.config !== p.state || paths.temp !== path.join(p.state, 'tmp')) {
    throw new OperatorError('旧構成の AGENT_NAME、CONFIG_DIR、TEMPORARY_DIR が新構成と一致しません。保存先を確認してください。');
  }
  const localPaths = {
    FUNCTIONS_DIR: 'functions', PROMPTS_DIR: 'prompts', AGENTS_MD_PATH: 'AGENTS.md',
  };
  for (const [key, file] of Object.entries(localPaths)) {
    if (env[key] && path.resolve(p.root, env[key]) !== path.join(paths.workspace, file)) {
      throw new OperatorError('旧構成に独自の参照パスがあります。標準の配置に整理してから移行してください。');
    }
  }
  const skip = new Set(['AGENT', 'AGENT_NAME', 'KAEDE_MANAGED', 'WORKSPACE_DIR', 'CONFIG_DIR', 'TEMPORARY_DIR',
    ...Object.keys(localPaths)]);
  const policy: Values = {}, secrets: Values = {};
  for (const [key, value] of Object.entries(env)) {
    if (skip.has(key) || value === undefined) continue;
    if (isSecretKey(key)) secrets[key] = value;
    else policy[key] = value;
  }
  try { validatePolicy(policy); }
  catch { throw new OperatorError('旧設定に未対応の項目または不正な値があります。設定を確認してください。'); }
  return { source: paths.workspace, policy, secrets };
}

export async function migrate(io: ConsoleIO, p: Paths, useDefault: boolean, relocate: boolean) {
  const agent = useDefault ? '' : p.id;
  const names = listBots(p.root);
  if (!names.includes(agent) || (useDefault && names.includes(p.id)) ||
      existsSync(safePath(path.join(p.state, 'policy.json')))) {
    throw new OperatorError('対象の旧構成がないか、同名の Bot が既に移行済みです。');
  }
  const { source, policy, secrets } = legacySettings(p, agent);
  const sharedRoot = source === path.dirname(p.work);
  const archive = path.join(p.root, 'workspace-before-' + p.id);
  if (sharedRoot && !relocate) throw new OperatorError('旧 workspace/ が親です。Bot を停止後、--relocate-root を追加してください。');
  if (relocate && !sharedRoot) throw new OperatorError('--relocate-root は旧 workspace/ 専用です。');
  if (overlaps(source, p.state) || (!sharedRoot && source !== p.work && overlaps(source, p.work))) {
    throw new OperatorError('コピー元と保存先の配置を確認してください。');
  }
  checkPaths(p, agent);
  assertAvailableWorkspace(source, agent, p.root);
  if (sharedRoot) assertAvailableWorkspace(archive, agent, p.root);
  io.print('旧設定とファイルを workspace/' + p.id + ' に移行します。Git 履歴と既存の状態を維持します。');
  if (sharedRoot) io.print('旧 workspace/ は workspace-before-' + p.id + '/ に退避します。');
  if (useDefault) io.print('旧 .env は .kaede/.backups/' + p.id + '/legacy.env に退避します。');
  await confirmStopped(io);
  await transaction(p, async (stage, move) => {
    checkPaths(p, agent);
    const draft = path.join(stage, 'workspace');
    tree(source, draft);
    installTemplates(p, draft, policy);
    chatSettings.parse(JSON.parse(read(path.join(draft, 'config.json'))));
    writeSettings(stage, policy, secrets);
    if (sharedRoot) move(source, archive);
    if (useDefault) move(path.join(p.root, '.env'), path.join(p.backups, 'legacy.env'));
    move(draft, p.work, source === p.work);
    for (const f of ['.env', 'policy.json']) move(path.join(stage, f), path.join(p.state, f));
  });
  io.print('移行が完了しました。AGENT=' + p.id + ' npm start で起動できます。');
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
