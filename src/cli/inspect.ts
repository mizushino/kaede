import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate as validCron } from 'node-cron';
import { assertAvailableWorkspace, botPaths, listBots, providers, resolveBotEnv } from '../core/config.js';
import { readConversation } from '../core/customization.js';
import { validateGrowthMaterials } from '../growth/materials.js';
import { loadGrowthConfig } from '../growth/runner.js';
import { workspaceSummary } from '../growth/health.js';
import { type ConsoleIO, OperatorError } from './dialog.js';
import { managementWarning, safePath } from './files.js';
import { featureSummary } from './wizard.js';

function providerName(env: NodeJS.ProcessEnv) {
  return providers.find(p => p === (env.AGENT_PROVIDER || 'copilot')) ?? 'unknown';
}

export function list(io: ConsoleIO, root: string) {
  const names = listBots(root);
  if (!names.length) io.print('登録済みの Bot はありません。npm run init で作成できます。');
  for (const id of names) {
    const label = id || '.env';
    try {
      const env = resolveBotEnv(id, {}, root);
      io.print([label, env.KAEDE_MANAGED ? '管理対象' : '旧構成', providerName(env), featureSummary(env)].join(' / '));
    } catch { io.print(label + ' / 設定を確認してください'); }
  }
}

function isolationWorks() {
  if (!process.execve) return false;
  const script = fileURLToPath(new URL('../../scripts/restrict-writes.py', import.meta.url));
  // Run the same ABI and enforcement checks as a real start, then exit.
  return spawnSync('/usr/bin/python3', ['-I', '-S', script, '{"roots":[],"read":[]}', '/usr/bin/true'],
    { stdio: 'ignore', timeout: 5000, env: {} }).status === 0;
}

const sdk = {
  copilot: '@github/copilot-sdk', claude: '@anthropic-ai/claude-agent-sdk',
  codex: '@openai/codex-sdk', antigravity: '@agentclientprotocol/sdk', acp: '@agentclientprotocol/sdk',
};

export async function doctor(io: ConsoleIO, root: string, id: string) {
  const warning = managementWarning(root, id);
  if (warning) {
    io.print('⚠️ ' + warning);
    return false;
  }
  if (!listBots(root).includes(id)) throw new OperatorError('Bot 名を確認してください。');
  const env = resolveBotEnv(id, {}, root);
  const provider = providerName(env);
  const paths = botPaths(env, root);
  const growth = loadGrowthConfig(env);
  let ok = true;
  async function check(label: string, run: () => boolean | Promise<boolean | string>) {
    let passed = false;
    try {
      const result = await run();
      passed = !!result;
      if (typeof result === 'string') label += '　' + result;
    } catch { /* Never print raw diagnostics. */ }
    if (!passed) ok = false;
    io.print((passed ? '✅ ' : '⚠️ ') + label);
  }
  io.print((id || '.env') + ' / ' + provider + ' / ' + featureSummary(env));
  await check('Node.js 24 以上', () => Number(process.versions.node.split('.')[0]) >= 24);
  if (process.platform === 'linux' || growth.learning) await check('Python と Landlock ABI 3 以上', isolationWorks);
  await check('保存先と他の Bot との分離', () => {
    for (const dir of Object.values(paths)) assertAvailableWorkspace(dir, id, root, dir !== paths.workspace);
    return statSync(paths.workspace).isDirectory();
  });
  if (statSync(safePath(path.join(paths.config, 'schedules.json.lock')), { throwIfNoEntry: false })?.isDirectory()) {
    io.print('⚠️ 旧形式の schedules.json.lock があります。Bot と関連する CLI の停止を確認後、ロックディレクトリを退避してください。');
    ok = false;
  }
  await check('Discord トークンの設定', () => !!env.DISCORD_BOT_TOKEN && env.DISCORD_BOT_TOKEN !== 'your_bot_token_here');
  await check('プロバイダーの SDK', () => provider !== 'unknown' && !!import.meta.resolve(sdk[provider]));
  const home = path.join(paths.config, 'home');
  const loggedIn = (file: string) => existsSync(safePath(path.join(home, file)));
  await check('AI の認証設定または CLI のログイン保存先（オフライン確認）', () => {
    switch (provider) {
      case 'copilot': return !!env.GITHUB_TOKEN || !!(env.COPILOT_PROVIDER_BASE_URL && env.AGENT_MODEL) || loggedIn('.copilot');
      case 'codex': return !!env.CODEX_API_KEY || loggedIn('.codex/auth.json');
      case 'claude': return !!(env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_AUTH_TOKEN) || loggedIn('.claude');
      case 'antigravity': return !!env.GEMINI_API_KEY || loggedIn('.gemini');
      case 'acp': return !!env.ACP_COMMAND;
      default: return false;
    }
  });
  if (env.KAEDE_MANAGED) {
    await check('管理設定と認証ファイルのアクセス権', () => ['policy.json', '.env'].every(f =>
      (statSync(safePath(path.join(paths.config, f))).mode & 0o077) === 0));
  }
  const { issues } = readConversation(paths.workspace, env);
  if (!issues.length) io.print('✅ 会話設定と指示ファイル');
  for (const { file, kind, detail } of issues) {
    ok = false;
    const repairable = env.KAEDE_MANAGED && kind !== 'unsafe' && (file === 'config.json' || file === 'personality.md');
    io.print('⚠️ 会話設定 ' + file + '　' + detail + (repairable ? '。npm run setup -- ' + id + ' で修復できます。' : ''));
  }
  await check('GROWTH の教材と定期設定', () => {
    validateGrowthMaterials({ WORKSPACE_DIR: paths.workspace });
    new Intl.DateTimeFormat('ja', { timeZone: growth.timezone });
    return !growth.cron || validCron(growth.cron);
  });
  if (growth.source) await check('自己改修用 Git 履歴', async () => {
    return (await workspaceSummary({ ...env, WORKSPACE_DIR: paths.workspace })).summary;
  });
  io.print('ネットワーク接続や認証の有効性は確認していません。');
  return ok;
}
