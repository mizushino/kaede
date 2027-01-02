import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate as validCron } from 'node-cron';
import { assertAvailableWorkspace, botPaths, hasDiscordToken, listBots, providers, resolveBotEnv } from '../core/config.js';
import { readConversation } from '../core/customization.js';
import { localVoiceModel, voiceSetupCommand } from '../core/voice_model.js';
import { validateGrowthMaterials } from '../growth/materials.js';
import { checkDiscordSkills } from '../growth/discord_skills.js';
import { loadGrowthConfig } from '../growth/runner.js';
import { workspaceSummary } from '../growth/health.js';
import { type ConsoleIO, OperatorError } from './dialog.js';
import { managementWarning, safePath } from './files.js';
import { featureSummary } from './setup/preview.js';
import { cliLogin, hasLogin } from './login.js';

function providerName(env: NodeJS.ProcessEnv) {
  return providers.find(p => p === (env.AGENT_PROVIDER || 'copilot')) ?? 'unknown';
}

export function list(io: ConsoleIO, root: string) {
  const names = listBots(root);
  if (!names.length) io.print('登録済みの Bot はありません。npm run setup で作成できます。');
  for (const id of names) {
    try {
      const env = resolveBotEnv(id, {}, root);
      io.print([id, providerName(env), featureSummary(env)].join(' / '));
    } catch { io.print(id + ' / 設定を確認してください'); }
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
    return passed;
  }
  io.print(id + ' / ' + provider + ' / ' + featureSummary(env));
  await check('Node.js 24 以上', () => Number(process.versions.node.split('.')[0]) >= 24);
  if (process.platform === 'linux' || growth.learning) await check('Python と Landlock ABI 3 以上', isolationWorks);
  await check('保存先と他の Bot との分離', () => {
    for (const dir of Object.values(paths)) assertAvailableWorkspace(dir, id, root, dir !== paths.workspace);
    return statSync(paths.workspace).isDirectory();
  });
  await check('Discord トークンの設定', () => hasDiscordToken(env.DISCORD_BOT_TOKEN));
  await check('プロバイダーの SDK', () => provider !== 'unknown' && !!import.meta.resolve(sdk[provider]));
  if (env.VOICE_ENABLED === '1') {
    const remote = !!env.VOICE_API_BASE_URL;
    const label = remote ? '音声認識モデルと Opus（npm run voice:setup -- --asr-only）'
      : `音声認識、Irodori-TTS v5 ${localVoiceModel(env).label} と Opus（${voiceSetupCommand(env)}）`;
    await check(label, async () => {
      const { createLocalASR, createSpeech } = await import('../discord/voice/speech.js');
      const { OpusCodec } = await import('../discord/voice/opus.js');
      await import('@discordjs/voice');
      const codec = new OpusCodec(48_000, 2);
      codec.delete();
      const { prepareVoiceReferences } = await import('../discord/voice/references.js');
      const references = remote ? {} : await prepareVoiceReferences(root, message => {
        ok = false;
        io.print('⚠️ ' + message);
      }, env);
      const speech = remote ? createLocalASR(root) : createSpeech(env, root, references);
      try {
        await speech.ready(AbortSignal.timeout(remote ? 45_000 : 95_000));
        if ('localVoices' in speech && speech.localVoices) {
          io.print('  登録済みの参照音声　' + speech.localVoices.join('、'));
        }
        return 'localDevice' in speech && speech.localDevice ? `合成は ${speech.localDevice}` : true;
      } finally {
        speech.close();
      }
    });
    if (remote) {
      io.print('  音声合成 API の接続と認証は未確認です。動作確認は npm run voice:check -- ' + id);
    }
  }
  const login = cliLogin(env);
  const ready = await check('AI の認証設定または CLI のログイン保存先（オフライン確認）', () => {
    if (provider === 'acp') return !!env.ACP_COMMAND;
    return login ? hasLogin(path.join(paths.config, 'home'), login.marker) : provider !== 'unknown';
  });
  if (!ready) io.print(login ? '  ログインするには npm run login -- ' + id : '  設定を確認するには npm run setup -- ' + id);
  await check('管理設定と認証ファイルのアクセス権', () => ['policy.json', '.env'].every(f =>
    (statSync(safePath(path.join(paths.config, f))).mode & 0o077) === 0));
  const { issues } = readConversation(paths.workspace);
  if (!issues.length) io.print('✅ 会話設定と指示ファイル');
  for (const { file, kind, detail } of issues) {
    ok = false;
    const repairable = kind !== 'unsafe' && (file === 'config.json' || file === 'personality.md');
    io.print('⚠️ 会話設定 ' + file + '　' + detail + (repairable ? '。npm run setup -- ' + id + ' で修復できます。' : ''));
  }
  const valid = await check('成長の教材と定期設定', () => {
    validateGrowthMaterials({ WORKSPACE_DIR: paths.workspace });
    new Intl.DateTimeFormat('ja', { timeZone: growth.timezone });
    return !growth.cron || validCron(growth.cron);
  });
  if (valid && growth.learning) await check('Discord スキルの模擬検証', async () => {
    const checked = await checkDiscordSkills(env);
    return checked.join('、') || '対象なし';
  });
  if (growth.source) await check('自己改修用 Git 履歴', async () => {
    return (await workspaceSummary({ ...env, WORKSPACE_DIR: paths.workspace })).summary;
  });
  io.print('ネットワーク接続や認証の有効性は確認していません。');
  return ok;
}
