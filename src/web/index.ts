import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBotEnv, runtimeConfig } from '../core/config.js';
import { launchRestricted } from '../core/isolation.js';

// Keep Discord credentials, tools and login home out of the public server.
const bot = resolveBotEnv('wakaba');
if (bot.AGENT_PROVIDER !== 'codex' || !bot.AGENT_MODEL || !bot.CODEX_API_KEY || bot.CODEX_BASE_URL || bot.CODEX_CONFIG_JSON) {
  throw new Error('Web 版には wakaba の OpenAI API キーとモデル設定が必要です。独自エンドポイントは使用できません。');
}
const state = path.join(runtimeConfig(bot).config, 'web');
const env: NodeJS.ProcessEnv = {
  CONFIG_DIR: state, TEMPORARY_DIR: path.join(state, 'tmp'), WORKSPACE_DIR: bot.WORKSPACE_DIR,
  AGENT_NAME: 'wakaba', AGENT_PROVIDER: 'codex',
};
for (const key of ['PATH', 'USER', 'LANG', 'TZ', 'AGENT_MODEL', 'AGENT_REASONING_EFFORT', 'CODEX_API_KEY',
  'VOICE_ENABLED', 'VOICE_API_BASE_URL', 'VOICE_API_KEY', 'VOICE_API_VOICE', 'VOICE_LOCAL_MODEL']) {
  if (bot[key] !== undefined) env[key] = bot[key];
}
process.env = env;
const entry = import.meta.url.endsWith('.ts') ? './runtime.ts' : './runtime.js';
launchRestricted(fileURLToPath(new URL(entry, import.meta.url)), process.argv.slice(2));
