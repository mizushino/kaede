import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { z } from 'zod';
import { workspacePath, storageRoot } from './workspace_paths.js';

export const botId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/;
export const providers = ['copilot', 'claude', 'codex', 'antigravity', 'acp'] as const;

export function growthEnabled(env = process.env) {
  return /^(1|true|yes|on|enabled)$/i.test(env.GROWTH_ENABLED?.trim() ?? '');
}

const secrets = new Set([
  'DISCORD_BOT_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'GROWTH_ISSUE_TOKEN', 'GROWTH_API_KEY',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'COPILOT_PROVIDER_API_KEY',
  'CODEX_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CODEX_CONFIG_JSON',
]);
export function isSecretKey(key: string) {
  return secrets.has(key) || /^ACP_ENV_[A-Za-z_]\w*$/.test(key);
}

const policyKeys = new Set(`AGENT_MODEL AGENT_PROVIDER AGENT_REASONING_EFFORT BOT_ADMIN_IDS
ENABLE_FUNCTION_TOOLS ENABLE_SCHEDULE_TOOLS MAX_RETRIES PERMISSION_AUTO_APPROVE RESPONSE_KEYWORDS
RESPONSE_MODE SESSION_SCOPE USER_RESPONSE_TIMEOUT_MS AUTO_COMPACT_THRESHOLD
ACP_APPROVAL_MODE ACP_ARGS ACP_AUTH_ERROR_MATCH ACP_COMMAND ACP_CONTEXT_WINDOW ACP_DISPLAY_NAME
ACP_ICON ACP_NAME ACP_PROMPT_HEADING ACP_STATE_SUBDIR
ANTIGRAVITY_APPROVAL_MODE ANTIGRAVITY_ARGS ANTIGRAVITY_COMMAND
ANTHROPIC_BASE_URL CLAUDE_COMMAND CLAUDE_ARGS CLAUDE_ALLOWED_TOOLS CLAUDE_DISALLOWED_TOOLS CLAUDE_PERMISSION_MODE
CODEX_APPROVAL_POLICY CODEX_AUTO_COMPACT_TOKEN_LIMIT CODEX_BASE_URL CODEX_MODELS CODEX_NETWORK_DISABLED
CODEX_PATH CODEX_SANDBOX_MODE CODEX_WEB_SEARCH_DISABLED
COPILOT_CLI_PATH COPILOT_MAX_CONTEXT_WINDOW_TOKENS COPILOT_MAX_PROMPT_TOKENS COPILOT_MODEL COPILOT_PROVIDER_TYPE
COPILOT_PROVIDER_BASE_URL COPILOT_BUFFER_EXHAUSTION_THRESHOLD COPILOT_BACKGROUND_COMPACTION_THRESHOLD
GROWTH_ACCEPTANCE_JSON GROWTH_ADMIN_IDS GROWTH_AUTO_APPLY GROWTH_AUTO_ROLLBACK GROWTH_CANDIDATES
GROWTH_CHAT_URL GROWTH_CRON GROWTH_CURIOSITY_ENABLED GROWTH_ENABLED GROWTH_EVALUATION
GROWTH_INPUT_USD_PER_MILLION GROWTH_ISSUES_ENABLED GROWTH_MAX_COMMITS_PER_DAY
GROWTH_MAX_EXPERIMENTS GROWTH_MAX_RETRIES GROWTH_MAX_RUNTIME_MINUTES GROWTH_MODEL GROWTH_OBJECTIVES
GROWTH_OUTPUT_USD_PER_MILLION GROWTH_PROJECTS_ENABLED GROWTH_PUSH GROWTH_REFLECT_WITH_AI
GROWTH_REPOSITORY GROWTH_RESEARCH_URL GROWTH_ROLLBACK_DROP_PERCENT GROWTH_ROLLBACK_MIN_SAMPLES
GROWTH_SOURCE_ENABLED GROWTH_SOURCE_OBJECTIVE GROWTH_STALE_DAYS GROWTH_TIMEZONE GROWTH_TRAINING_ENABLED`.split(/\s+/));

// Existing policies and migrated .env files may still name these limits.
// Omit them from the runtime environment and the next save.
const retiredAiLimits = new Set([
  'GROWTH_MAX_AI_CALLS', 'GROWTH_MAX_INPUT_BYTES', 'GROWTH_MAX_TOKENS', 'GROWTH_MAX_COST_USD', 'GROWTH_OUTPUT_RESERVE',
]);

export function validatePolicy(input: unknown): Record<string, string> {
  const data: Record<string, string> = {};
  for (const [key, value] of Object.entries(z.record(z.string(), z.unknown()).parse(input))) {
    if (retiredAiLimits.has(key)) continue;
    if (!policyKeys.has(key)) throw new Error('Unsupported policy key: ' + key);
    if (typeof value !== 'string' || value.includes('\0')) throw new Error('Invalid policy value: ' + key);
    data[key] = value;
  }
  if (data.AGENT_PROVIDER) z.enum(providers).parse(data.AGENT_PROVIDER);
  if (data.RESPONSE_MODE) z.enum(['mention', 'keyword', 'all', 'off']).parse(data.RESPONSE_MODE);
  if (data.SESSION_SCOPE) z.enum(['channel', 'server']).parse(data.SESSION_SCOPE);
  if (data.GROWTH_EVALUATION) z.enum(['smallest', 'speed']).parse(data.GROWTH_EVALUATION);
  for (const [key, max] of Object.entries({
    GROWTH_MAX_RUNTIME_MINUTES: 1440, GROWTH_MAX_RETRIES: 5, GROWTH_CANDIDATES: 5,
    GROWTH_ROLLBACK_DROP_PERCENT: 100, GROWTH_STALE_DAYS: 3650, GROWTH_MAX_EXPERIMENTS: 1e9,
    GROWTH_MAX_COMMITS_PER_DAY: 1e9, GROWTH_ROLLBACK_MIN_SAMPLES: 1e9,
  })) {
    if (data[key] && (!/^\d+$/.test(data[key]) || Number(data[key]) > max)) throw new Error('Invalid ' + key);
  }
  if (data.ACP_STATE_SUBDIR && !botId.test(data.ACP_STATE_SUBDIR)) throw new Error('Invalid ACP_STATE_SUBDIR');
  for (const key of ['BOT_ADMIN_IDS', 'GROWTH_ADMIN_IDS']) {
    if (data[key] && data[key].split(',').some(id => !/^\d{1,20}$/.test(id.trim()))) throw new Error('Invalid ' + key);
  }
  return data;
}

function read(root: string, file: string) {
  const target = workspacePath(root, file);
  if (!fs.existsSync(target)) return;
  if (!fs.statSync(target).isFile()) throw new Error('Expected a configuration file');
  return fs.readFileSync(target, 'utf8');
}

export function listBots(root = process.cwd()): string[] {
  const names = new Set<string>();
  for (const f of fs.readdirSync(root, { withFileTypes: true })) {
    if (!f.isFile()) continue;
    if (f.name === '.env') names.add('');
    if (/^\.env\.[\w-]+$/.test(f.name) && !['.env.defaults', '.env.example'].includes(f.name)) names.add(f.name.slice(5));
  }
  const dir = workspacePath(root, '.kaede');
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (f.isDirectory() && botId.test(f.name) && fs.existsSync(path.join(dir, f.name, 'policy.json'))) names.add(f.name);
    }
  }
  return [...names].sort();
}

export function systemEnvironment(base: NodeJS.ProcessEnv) {
  return Object.fromEntries(Object.entries(base).filter(([k]) => /^(PATH|USER|LANG|LC_.*|TZ|HOME|SHELL|TERM|NODE_ENV|pm_id|pm_err_log_path|NO_COLOR|FORCE_COLOR)$/.test(k)));
}

// The CLI flushes this journal before the first rename and keeps it through
// the last move or rollback. Other bots can start while this one is offline.
export function pendingManagement(root: string, id: string) {
  if (!botId.test(id)) return;
  const prefix = 'workspace-staging-' + id + '.';
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const name = entry.name;
    if (!entry.isDirectory() || !name.startsWith(prefix) || !/^[a-zA-Z0-9]{6}$/.test(name.slice(prefix.length))) continue;
    const journal = workspacePath(root, path.join(name, 'moves.jsonl'));
    if (fs.lstatSync(journal, { throwIfNoEntry: false })) return name;
  }
}

// Pin both files across the journal check. Even a transaction that finishes
// during startup cannot swap a new key into a descriptor for the old policy.
// No reader lock needs to be created on a read-only or unmanaged install.
function managedSettings(root: string, agent: string) {
  const opened = new Map<string, number | undefined>();
  function open(name: string) {
    const file = workspacePath(root, path.join('.kaede', agent, name));
    let fd: number | undefined;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    opened.set(file, fd);
    return fd;
  }
  try {
    const policy = open('policy.json');
    const credentials = policy === undefined ? undefined : open('.env');
    if (pendingManagement(root, agent)) throw new Error('Bot management pending. Run doctor before starting.');
    for (const [file, fd] of opened) {
      const held = fd === undefined ? undefined : fs.fstatSync(fd, { bigint: true });
      const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if ((held && (!held.isFile() || held.nlink !== 1n)) || held?.dev !== current?.dev || held?.ino !== current?.ino) {
        throw new Error('Bot settings changed during startup. Retry after management finishes.');
      }
    }
    if (policy !== undefined) return {
      policy: fs.readFileSync(policy, 'utf8'),
      credentials: credentials === undefined ? '' : fs.readFileSync(credentials, 'utf8'),
    };
  } finally {
    for (const fd of opened.values()) if (fd !== undefined) fs.closeSync(fd);
  }
}

export function resolveBotEnv(agent = '', base: NodeJS.ProcessEnv = process.env, root = process.cwd()): NodeJS.ProcessEnv {
  if (agent && !/^[\w-]+$/.test(agent)) throw new Error('Invalid AGENT');
  const settings = agent ? managedSettings(root, agent) : undefined;
  if (settings) {
    if (!botId.test(agent)) throw new Error('Invalid managed bot name');
    const state = path.join('.kaede', agent);
    const credentials = parseEnv(settings.credentials);
    if (Object.keys(credentials).some(k => !isSecretKey(k))) throw new Error('Invalid key in bot credentials');
    // A supervised restart must not inherit another bot's credentials or settings.
    return {
      ...systemEnvironment(base), ...validatePolicy(JSON.parse(settings.policy)), ...credentials,
      AGENT: agent, AGENT_NAME: agent, KAEDE_MANAGED: '1',
      WORKSPACE_DIR: path.resolve(root, 'workspace', agent), CONFIG_DIR: path.resolve(root, state),
      TEMPORARY_DIR: path.resolve(root, state, 'tmp'),
    };
  }
  return legacyEnv(agent, base, root);
}

function legacyEnv(agent: string, base: NodeJS.ProcessEnv, root: string) {
  const defaults = parseEnv(read(root, '.env.defaults') ?? '');
  const selected = parseEnv(read(root, agent ? '.env.' + agent : '.env') ?? '');
  return { ...base, ...defaults, ...selected, AGENT: agent, KAEDE_MANAGED: '' };
}

export function overlaps(a: string, b: string) {
  const left = path.resolve(a), right = path.resolve(b);
  return left === right || left.startsWith(right + path.sep) || right.startsWith(left + path.sep);
}

export function botPaths(env: NodeJS.ProcessEnv, root = process.cwd()) {
  const name = env.AGENT_NAME || 'agent';
  if (!/^[\w-]+$/.test(name)) throw new Error('Invalid AGENT_NAME');
  const state = path.join('.kaede', name);
  return {
    workspace: path.resolve(root, env.WORKSPACE_DIR || 'workspace'),
    config: path.resolve(root, env.CONFIG_DIR || state),
    temp: path.resolve(root, env.TEMPORARY_DIR || path.join(state, 'tmp')),
  };
}

// Managed storage locations are fixed. Do not open another bot's credentials
// or parse its policy just to check for overlapping paths.
function registeredPaths(id: string, root = process.cwd()) {
  if (id && fs.existsSync(path.join(root, '.kaede', id, 'policy.json'))) {
    return botPaths({ AGENT_NAME: id, WORKSPACE_DIR: path.join('workspace', id) }, root);
  }
  return botPaths(legacyEnv(id, {}, root), root);
}

export function assertAvailableWorkspace(dir: string, excludeAgent?: string, root = process.cwd(), state = false) {
  const target = storageRoot(path.resolve(root, dir), state);
  for (const id of listBots(root)) {
    if (id === excludeAgent) continue;
    const paths = registeredPaths(id, root);
    if (Object.values(paths).some(other => overlaps(target, other))) {
      throw new Error('Bot directory overlaps ' + (id || '.env') + '. Choose separate directories before continuing.');
    }
  }
}

export function runtimeConfig(env = process.env) {
  const paths = botPaths(env);
  const workspace = storageRoot(paths.workspace);
  const config = storageRoot(paths.config, true);
  const temp = storageRoot(paths.temp, true);
  if (overlaps(workspace, config) || overlaps(workspace, temp) || overlaps(temp, path.join(config, 'home'))) {
    throw new Error('Workspace, state, temporary storage and login home must be separate');
  }
  return {
    workspace, config, temp,
    name: env.AGENT_NAME || 'agent',
    provider: z.enum(providers).parse(env.AGENT_PROVIDER?.trim().toLowerCase() || 'copilot'),
    model: env.AGENT_MODEL?.trim() || '',
    scope: z.enum(['channel', 'server']).parse(env.SESSION_SCOPE || 'channel'),
  };
}

/** Resolve once in the launcher. SDKs and embedded MCP tools use the same selection. */
export function loadBotEnvironment() {
  const id = process.env.AGENT?.trim() || '';
  let env: NodeJS.ProcessEnv;
  try { env = resolveBotEnv(id); }
  catch { throw new Error('Invalid or incomplete bot settings. Check the bot name and run doctor before starting.'); }
  const paths = runtimeConfig(env);
  const names = listBots();
  if (names.length) {
    for (const other of names) {
      if (other === id) continue;
      const peer = registeredPaths(other);
      if ([paths.workspace, paths.temp, paths.config].some(dir =>
        Object.values(peer).some(p => overlaps(dir, p)))) {
        throw new Error('Bot directories overlap. Check WORKSPACE_DIR, CONFIG_DIR and TEMPORARY_DIR for ' + (other || '.env'));
      }
    }
  }
  if (env.KAEDE_MANAGED === '1') {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  }
  Object.assign(process.env, env, { KAEDE_BOT_LIST: JSON.stringify(names) });
}
