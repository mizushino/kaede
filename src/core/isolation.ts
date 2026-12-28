import { parseEnv } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfiguredTemporaryDir } from './temporary_dir.js';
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
  const workspace = storageRoot(env.WORKSPACE_DIR || 'workspace');
  functionsPath(workspace);
  const state = storageRoot(env.CONFIG_DIR || path.join('.kaede', env.AGENT_NAME || 'agent'), true);
  const temp = storageRoot(getConfiguredTemporaryDir(), true);
  const home = privateHome(env);
  const roots = [workspace, state, temp];
  for (const dir of [...roots, home]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The project root, shared home, other agents, /proc and /tmp are never
  // granted recursively. Select only the current agent's env file for MCP.
  const agent = env.AGENT?.trim();
  if (agent && !/^[\w-]+$/.test(agent)) throw new Error('Invalid AGENT');
  const selected = agent ? '.env.' + agent : '.env';
  const reads = [entry, process.execPath, 'src', 'dist', 'node_modules', 'tsconfig.json', 'package.json',
    selected, path.resolve(process.execPath, '../../lib/node_modules/npm')];
  for (const key of ['CODEX_PATH', 'CLAUDE_COMMAND', 'ANTIGRAVITY_COMMAND', 'ACP_COMMAND']) {
    const binary = env[key];
    if (binary && path.isAbsolute(binary) && fs.statSync(binary, { throwIfNoEntry: false })?.isFile()) {
      reads.push(fs.realpathSync(binary));
    }
  }
  const read = reads.map(p => path.resolve(p)).filter(p => fs.existsSync(p)).map(p => {
    if (fs.realpathSync(p) !== p) throw new Error('Refusing redirected runtime path');
    return p;
  });
  const launch = entry.endsWith('.ts') ? ['--import', 'tsx', entry] : [entry];
  const python = '/usr/bin/python3';
  const configured = fs.existsSync(selected) ? parseEnv(fs.readFileSync(selected, 'utf8')) : {};
  const scoped: NodeJS.ProcessEnv = {};
  const platform = /^(PATH|USER|SHELL|LANG|LC_.*|TZ|NODE_ENV|TERM|pm_id|pm_err_log_path|NO_COLOR|FORCE_COLOR)$/;
  const app = /^(AGENT|AGENT_.*|AGENTS_MD_PATH|CONFIG_DIR|FUNCTIONS_DIR|PROMPTS_DIR|WORKSPACE_DIR|TEMPORARY_DIR|DISCORD_BOT_TOKEN|MAX_RETRIES|AUTO_COMPACT_THRESHOLD|SESSION_SCOPE|PERMISSION_AUTO_APPROVE|USER_RESPONSE_TIMEOUT_MS|RESPONSE_.*|ENABLE_.*|GROWTH_.*)$/;
  const provider = env.AGENT_PROVIDER?.trim().toLowerCase() || 'copilot';
  const providers: Record<string, RegExp> = {
    codex: /^(CODEX_|OPENAI_)/, copilot: /^(COPILOT_|GITHUB_TOKEN$)/,
    claude: /^(CLAUDE_|ANTHROPIC_)/, acp: /^ACP_/, antigravity: /^(ANTIGRAVITY_|GEMINI_)/,
  };
  for (const [name, value] of Object.entries(env)) {
    if (platform.test(name) || app.test(name) || providers[provider]?.test(name) ||
        Object.hasOwn(configured, name) || (env.GROWTH_PUSH === '1' && name === 'GH_TOKEN')) scoped[name] = value;
  }
  process.execve(python, [python, '-I', '-S', guardScript, JSON.stringify({ roots, read }), process.execPath, ...launch, ...args],
    { ...scoped, HOME: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      GH_CONFIG_DIR: path.join(home, '.config/gh'), TMPDIR: temp, TMP: temp, TEMP: temp });
  throw new Error('Could not apply workspace isolation');
}
