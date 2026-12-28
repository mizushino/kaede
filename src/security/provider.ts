import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { overlaps, runtimeConfig } from '../core/config.js';
import { storageRoot, workspacePath } from '../core/workspace_paths.js';

export const providerRunner = fileURLToPath(new URL('../../scripts/provider-runner.py', import.meta.url));
const resolve = createRequire(import.meta.url).resolve;
type Provider = 'copilot' | 'claude' | 'codex' | 'acp' | 'antigravity';

const credentials: Record<Provider, string[]> = {
  copilot: ['COPILOT_MODEL', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN', 'COPILOT_SDK_AUTH_TOKEN', 'COPILOT_CONNECTION_TOKEN'],
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SDK_VERSION'],
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_HOME', 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE'],
  antigravity: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  acp: [],
};

function bundled(provider: Provider) {
  if (provider === 'codex') {
    const pkg = resolve('@openai/codex/package.json');
    return path.join(path.dirname(pkg), 'bin/codex.js');
  }
  if (provider === 'copilot') {
    // Select the same platform package as the SDK, but force the stdio transport.
    for (const platform of ['linux-' + process.arch, 'linuxmusl-' + process.arch]) {
      try {
        const pkg = resolve('@github/copilot-sdk-' + platform + '/package.json');
        return path.join(path.dirname(pkg), 'prebuilds', platform, 'copilot-runtime');
      } catch { /* optional platform package */ }
    }
  }
  throw new Error('Missing CLI for ' + provider);
}

function executable(provider: Provider, command?: string) {
  const value = command || bundled(provider);
  const candidates = value.includes('/') ? [path.resolve(value)] :
    (process.env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, value));
  for (const file of candidates) {
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return fs.realpathSync(file);
  }
  throw new Error('Missing CLI for ' + provider);
}

function homeDirectories(home: string, provider: Provider) {
  // Grant selected descendants rather than HOME itself. In particular, gh's
  // login in .config/gh belongs exclusively to the operator and Growth.
  const names = ['.cache', '.local', '.' + provider, '.config/' + provider];
  if (provider === 'antigravity') names.push('.gemini');
  return names.map(name => {
    const dir = workspacePath(home, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  });
}

/** Always derive grants from the trusted launcher, never from CLI-specific
 * environment overrides. Only direct, non-launched library calls and the
 * non-Linux compatibility path use the SDK's unwrapped defaults. */
export function providerLaunch(provider: Provider, command: string | undefined, env: NodeJS.ProcessEnv, growthDir?: string) {
  if (process.platform !== 'linux' || process.env.KAEDE_RESTRICTED !== '1') return;
  const { workspace, config, temp } = runtimeConfig();
  if (['memory', 'growth', 'growth-control', 'function-use'].some(dir => overlaps(temp, path.join(config, dir)))) {
    throw new Error('Provider temporary storage overlaps private bot state');
  }
  const home = storageRoot(path.join(config, 'home'), true);
  const cwd = growthDir ? workspacePath(temp, growthDir) : workspace;
  const binary = executable(provider, command);
  if (overlaps(config, binary)) throw new Error('Provider CLI must be separate from bot state');
  const read = [binary, process.execPath, 'src', 'dist', 'tsconfig.json', 'node_modules', 'package.json']
    .map(file => path.resolve(file)).filter(file => fs.existsSync(file));
  const roots = [...homeDirectories(home, provider), cwd];
  if (!growthDir) roots.push(temp);

  const child: Record<string, string> = {
    AGENT_PROVIDER: provider, HOME: home, PATH: process.env.PATH || '/usr/bin:/bin',
    TMPDIR: growthDir || temp, TMP: growthDir || temp, TEMP: growthDir || temp,
  };
  for (const key of ['USER', 'LANG', 'LC_ALL', 'TZ', 'SHELL', 'TERM', 'NO_COLOR', 'FORCE_COLOR', 'CLICOLOR',
    ...credentials[provider]]) {
    if (env[key] !== undefined) child[key] = env[key];
  }
  if (provider === 'acp') {
    // Project explicitly configured ACP variables only. Never inherit an
    // identically named secret from the bot process.
    for (const [key, value] of Object.entries(process.env)) {
      if (!key.startsWith('ACP_ENV_') || value === undefined) continue;
      const name = key.slice('ACP_ENV_'.length);
      if (/^(KAEDE_|GROWTH_|DISCORD_|GH_|BOT_|CONFIG_DIR$|NODE_|LD_|PYTHON)/.test(name) ||
          Object.hasOwn(child, name)) continue;
      child[name] = value;
    }
  }
  const argv = /\.[cm]?js$/.test(binary) ? [process.execPath, binary] : [binary];
  child.KAEDE_PROVIDER_SPEC = JSON.stringify({
    cwd, command: argv, policy: { roots, read }, env: [...Object.keys(child), ...credentials[provider]],
  });
  return { command: providerRunner, env: child };
}
