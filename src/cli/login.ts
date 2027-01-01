import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { listBots, resolveBotEnv, systemEnvironment } from '../core/config.js';
import { OperatorError } from './dialog.js';
import { mkdir, safePath } from './files.js';

export const claudeTokenKeys = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'] as const;

export function claudeAuthMode(env: NodeJS.ProcessEnv) {
  if (claudeTokenKeys.some(key => env[key])) return 'token';
  return env.ANTHROPIC_API_KEY ? 'key' : 'cli';
}

// Only fixed login commands run with the operator's privileges. Bot-supplied
// executables and argument overrides belong to the restricted runtime.
export function cliLogin(env: NodeJS.ProcessEnv) {
  switch (env.AGENT_PROVIDER || 'copilot') {
    case 'claude':
      if (claudeAuthMode(env) !== 'cli') return;
      return { command: 'claude', args: ['auth', 'login'], marker: '.claude/.credentials.json' };
    case 'codex':
      if (env.CODEX_API_KEY) return;
      return { command: 'codex', args: ['login'], marker: '.codex/auth.json' };
    case 'copilot':
      if (env.GITHUB_TOKEN || (env.COPILOT_PROVIDER_BASE_URL && env.AGENT_MODEL)) return;
      return { command: 'copilot', args: ['login'], marker: '.copilot' };
    case 'antigravity':
      if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) return;
      return { command: 'agy', args: ['login'], marker: '.gemini' };
  }
}

export function hasLogin(home: string, marker: string) {
  const info = statSync(safePath(path.join(home, marker)), { throwIfNoEntry: false });
  return marker.endsWith('.json') ? !!info?.isFile() && info.size > 0 : !!info?.isDirectory();
}

export function login(root: string, id?: string) {
  if (!id || !listBots(root).includes(id)) {
    throw new OperatorError('npm run list で Bot 名を確認し、npm run login -- Bot名 を実行してください。');
  }
  const env = resolveBotEnv(id, {}, root);
  if (env.AGENT_PROVIDER === 'acp') {
    throw new OperatorError('汎用 ACP は接続先の CLI に従って認証してください。設定は npm run setup -- ' + id);
  }
  const plan = cliLogin(env);
  if (!plan) {
    console.log('キーまたは独自接続先が設定済みです。認証方式の変更は npm run setup -- ' + id);
    return;
  }
  const home = path.join(env.CONFIG_DIR!, 'home');
  mkdir(home);
  safePath(path.join(home, plan.marker));
  const child: NodeJS.ProcessEnv = { ...systemEnvironment(process.env), HOME: home };
  if (plan.command === 'claude') child.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
  if (plan.command === 'codex') {
    child.CODEX_HOME = path.join(home, '.codex');
    mkdir(child.CODEX_HOME);
  }
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) {
    if (plan.command === 'codex') plan.args.push('--device-auth');
    if (plan.command === 'agy') plan.args.push('--no-browser');
  }
  const agy = path.join(root, '.kaede', 'bin', 'agy');
  const command = plan.command === 'agy' && existsSync(agy) ? safePath(agy) : plan.command;
  console.log(id + ' / ' + (env.AGENT_PROVIDER || 'copilot') + ' の専用ホームでログインします。');
  const result = spawnSync(command, plan.args, { cwd: home, env: child, stdio: 'inherit' });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    throw new OperatorError(plan.command + ' が見つかりません。CLI をインストールしてから再実行してください。');
  }
  if (result.status !== 0) throw new OperatorError('ログインを完了できませんでした。再試行は npm run login -- ' + id);
  if (!hasLogin(home, plan.marker)) throw new OperatorError('専用ホームの認証情報を確認できません。npm run doctor -- ' + id);
  console.log('ログイン先を確認しました。設定の確認は npm run doctor -- ' + id);
}
