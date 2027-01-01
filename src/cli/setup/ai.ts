import { providers } from '../../core/config.js';
import type { Choice } from '../dialog.js';
import type { Values } from '../files.js';
import { claudeAuthMode, claudeTokenKeys } from '../login.js';
import { nonempty, validUrl, type Questions } from './fields.js';

export async function configureAI(q: Questions, start: 'provider' | 'auth' = 'provider') {
  const { ask, policy, secrets, field, secret, clearCredentials } = q;
  const previous = { ...policy };
  const current = policy.AGENT_PROVIDER || 'copilot';
  const provider = start === 'auth' ? current : await ask('AI プロバイダー', { choices: providers, initial: current });
  policy.AGENT_PROVIDER = provider;
  let changed = provider !== current;
  const key = ({ copilot: 'GITHUB_TOKEN', claude: 'ANTHROPIC_API_KEY', codex: 'CODEX_API_KEY' } as Values)[provider];
  if (key) {
    const copilot = provider === 'copilot';
    const choices: Choice[] = [['cli', 'CLI でログイン'], ['key', copilot ? 'GitHub トークン' : 'API キー']];
    if (copilot) choices.push(['byok', '独自の接続先（BYOK）']);
    const initial = provider === 'claude' ? claudeAuthMode(secrets)
      : copilot && policy.COPILOT_PROVIDER_BASE_URL ? 'byok' : secrets[key] ? 'key' : 'cli';
    if (initial === 'token') choices.push(['token', '保存済みのトークン設定を維持']);
    const auth = await ask('認証方式', { choices, initial });
    if (auth === 'key') await secret(key, key);
    else if (auth !== 'token') delete secrets[key];
    if (provider === 'claude' && auth !== 'token') {
      if (initial === 'token') q.print('保存時に以前の Claude 認証トークンを解除します。');
      for (const token of claudeTokenKeys) delete secrets[token];
    }
    if (auth === 'byok') {
      const url = await field('COPILOT_PROVIDER_BASE_URL', '接続先 URL', '', validUrl);
      const type = await ask('API 形式', {
        choices: ['openai', 'azure', 'anthropic'], initial: policy.COPILOT_PROVIDER_TYPE || 'openai',
      });
      policy.COPILOT_PROVIDER_TYPE = type;
      if (url !== previous.COPILOT_PROVIDER_BASE_URL || type !== (previous.COPILOT_PROVIDER_TYPE || 'openai')) {
        clearCredentials('COPILOT_PROVIDER_API_KEY');
        delete policy.COPILOT_PROVIDER_WIRE_API;
        changed = true;
      }
      await secret('COPILOT_PROVIDER_API_KEY', 'API キー（任意）', true);
    } else if (copilot) {
      if (previous.COPILOT_PROVIDER_BASE_URL) changed = true;
      delete policy.COPILOT_PROVIDER_BASE_URL;
      delete policy.COPILOT_PROVIDER_TYPE;
      delete policy.COPILOT_PROVIDER_WIRE_API;
      delete secrets.COPILOT_PROVIDER_API_KEY;
    }
  } else if (provider === 'acp') {
    const command = await field('ACP_COMMAND', 'ACP CLI の実行ファイル', '', nonempty);
    const args = await field('ACP_ARGS', '起動引数', '--acp');
    if (command !== previous.ACP_COMMAND || (args || '--acp') !== (previous.ACP_ARGS || '--acp')) {
      // Any ACP_ENV_* name can carry credentials for the previous executable.
      clearCredentials(...Object.keys(secrets).filter(k => k.startsWith('ACP_ENV_')));
      changed = true;
    }
    await secret('ACP_ENV_API_KEY', 'CLI に渡す API キー（任意）', true);
  } else {
    const command = await field('ANTIGRAVITY_COMMAND', 'Antigravity CLI の実行ファイル（空で自動検出）');
    if (command !== (previous.ANTIGRAVITY_COMMAND || '')) {
      clearCredentials('GEMINI_API_KEY', 'GOOGLE_API_KEY');
      changed = true;
    }
  }
  if (changed) {
    delete policy.AGENT_MODEL;
    delete policy.AGENT_REASONING_EFFORT;
    if (provider === 'copilot') delete policy.COPILOT_MODEL;
    if (!previous.GROWTH_CHAT_URL) delete policy.GROWTH_MODEL;
  }
  await configureModel(q);
}

export async function configureModel({ policy, model, print }: Questions) {
  print('モデル候補はオフラインの例です。利用可否は契約や接続先によって異なります。');
  const byok = (policy.AGENT_PROVIDER || 'copilot') === 'copilot' && !!policy.COPILOT_PROVIDER_BASE_URL;
  const previousModel = policy.AGENT_MODEL;
  await model('モデル名', 'AGENT_MODEL', byok);
  if (byok && previousModel !== policy.AGENT_MODEL) delete policy.COPILOT_MODEL;
}
