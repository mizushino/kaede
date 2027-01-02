import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { providerRunner } from '../security/provider.js';
import { runtimeConfig } from './config.js';
import { voiceGpuBackend } from './voice_gpu.js';
import { functionsPath, storageRoot } from './workspace_paths.js';

const guardScript = fileURLToPath(new URL('../../scripts/restrict-writes.py', import.meta.url));

export function privateHome(env: NodeJS.ProcessEnv) {
  const state = env.CONFIG_DIR || path.join('.kaede', env.AGENT_NAME || 'agent');
  return storageRoot(path.join(state, 'home'), true);
}

export function launchRestricted(entry: string, args: string[] = []): never {
  if (process.platform !== 'linux' || !process.execve) {
    throw new Error('Workspace isolation requires Linux with Landlock and Node.js with process.execve');
  }
  const env = process.env;
  const { workspace, config: state, temp } = runtimeConfig(env);
  functionsPath(workspace);
  const home = privateHome(env);
  const roots = [workspace, state, temp];
  for (const dir of [...roots, home]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const reads = [entry, process.execPath, 'src', 'dist', 'node_modules', 'tsconfig.json', 'package.json',
    guardScript, providerRunner, 'templates/default', path.resolve(process.execPath, '../../lib/node_modules/npm')];
  if (env.AGENT_PROVIDER === 'antigravity') reads.push('.kaede/bin/agy');
  const voice = env.VOICE_ENABLED === '1' && /^runtime\.(ts|js)$/.test(path.basename(entry));
  const voiceGpu = voice && !env.VOICE_API_BASE_URL && !!voiceGpuBackend(process.cwd());
  if (voice) reads.push('voice', '.voice');
  for (const key of ['COPILOT_CLI_PATH', 'CODEX_PATH', 'CLAUDE_COMMAND', 'ANTIGRAVITY_COMMAND', 'ACP_COMMAND']) {
    const binary = env[key];
    if (binary?.includes('/') && fs.statSync(binary, { throwIfNoEntry: false })?.isFile()) {
      reads.push(fs.realpathSync(binary));
    }
  }
  const read = reads.map(p => path.resolve(p)).filter(p => fs.existsSync(p)).map(p => {
    if (fs.realpathSync(p) !== p) throw new Error('Refusing redirected runtime path');
    return p;
  });
  const launch = entry.endsWith('.ts') ? ['--import', 'tsx', entry] : [entry];
  const python = '/usr/bin/python3';
  const scoped: NodeJS.ProcessEnv = {};
  const platform = /^(PATH|USER|SHELL|LANG|LC_.*|TZ|NODE_ENV|TERM|pm_id|pm_err_log_path|NO_COLOR|FORCE_COLOR)$/;
  const app = /^(BOT_ADMIN_IDS|KAEDE_BOT_LIST|AGENT|AGENT_.*|CONFIG_DIR|WORKSPACE_DIR|TEMPORARY_DIR|DISCORD_BOT_TOKEN|MAX_RETRIES|AUTO_COMPACT_THRESHOLD|SESSION_SCOPE|PERMISSION_AUTO_APPROVE|USER_RESPONSE_TIMEOUT_MS|RESPONSE_.*|ENABLE_.*|GROWTH_.*)$/;
  const provider = env.AGENT_PROVIDER?.trim().toLowerCase() || 'copilot';
  const providers: Record<string, RegExp> = {
    codex: /^(CODEX_|OPENAI_)/, copilot: /^(COPILOT_|GITHUB_TOKEN$)/,
    claude: /^(CLAUDE_|ANTHROPIC_)/, acp: /^ACP_/, antigravity: /^(ANTIGRAVITY_|GEMINI_|GOOGLE_API_KEY$)/,
  };
  for (const [name, value] of Object.entries(env)) {
    if (platform.test(name) || app.test(name) || providers[provider]?.test(name) ||
        (voice && (name === 'VOICE_ENABLED' || name === 'VOICE_SILENCE_MS' || name === 'VOICE_API_BASE_URL' ||
          ((name === 'KAEDE_VOICE_REFERENCES' || name === 'VOICE_LOCAL_MODEL') && !env.VOICE_API_BASE_URL) ||
          ((name === 'VOICE_API_KEY' || name === 'VOICE_API_VOICE') && env.VOICE_API_BASE_URL))) ||
        (env.GROWTH_PUSH === '1' && name === 'GH_TOKEN')) scoped[name] = value;
  }
  process.execve(python, [python, '-I', '-S', guardScript, JSON.stringify({ roots, read, voiceGpu }), process.execPath, ...launch, ...args],
    { ...scoped, KAEDE_RESTRICTED: '1', HOME: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      GH_CONFIG_DIR: path.join(home, '.config/gh'), TMPDIR: temp, TMP: temp, TEMP: temp });
  throw new Error('Could not apply workspace isolation');
}
