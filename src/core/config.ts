import { growthLimit, growthLimitKeys } from './growth_settings.js';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { z } from 'zod';
import { localVoiceModel } from './voice_model.js';
import { workspacePath, storageRoot } from './workspace_paths.js';

export const botId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/;
export const providers = ['codex', 'claude', 'antigravity', 'copilot', 'acp'] as const;
export const sessionScope = z.enum(['server', 'channel', 'global']);
export const responseMode = z.enum(['mention', 'keyword', 'all', 'off']);
export const apiVoice = z.enum(['custom', 'voice1', 'voice2', 'voice3']);
export type ApiVoice = z.infer<typeof apiVoice>;
// Local names are also Discord autocomplete values. "custom" selects the caption.
export const localVoiceName = z.string().min(1).max(100).refine(name =>
  name.isWellFormed() && name === name.trim() && !/[\/\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) &&
  name !== '.' && name !== '..' && name !== 'custom');

export function growthEnabled(env = process.env) {
  return /^(1|true|yes|on|enabled)$/i.test(env.GROWTH_ENABLED?.trim() ?? '');
}

export function hasDiscordToken(token: string | undefined): token is string {
  return !!token?.trim() && token.trim() !== 'your_bot_token_here';
}

const secrets = new Set([
  'DISCORD_BOT_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'GROWTH_API_KEY', 'VOICE_API_KEY',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'COPILOT_PROVIDER_API_KEY',
  'CODEX_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CODEX_CONFIG_JSON',
]);
export function isSecretKey(key: string) {
  return secrets.has(key) || /^ACP_ENV_[A-Za-z_]\w*$/.test(key);
}

const policyKeys = new Set(`AGENT_MODEL AGENT_PROVIDER AGENT_REASONING_EFFORT BOT_ADMIN_IDS
ENABLE_FUNCTION_TOOLS ENABLE_SCHEDULE_TOOLS VOICE_ENABLED VOICE_SILENCE_MS VOICE_LOCAL_MODEL VOICE_API_BASE_URL VOICE_API_VOICE
MAX_RETRIES PERMISSION_AUTO_APPROVE RESPONSE_KEYWORDS
RESPONSE_MODE SESSION_SCOPE USER_RESPONSE_TIMEOUT_MS AUTO_COMPACT_THRESHOLD
ACP_APPROVAL_MODE ACP_ARGS ACP_AUTH_ERROR_MATCH ACP_COMMAND ACP_CONTEXT_WINDOW ACP_DISPLAY_NAME
ACP_ICON ACP_NAME ACP_PROMPT_HEADING ACP_STATE_SUBDIR
ANTIGRAVITY_APPROVAL_MODE ANTIGRAVITY_ARGS ANTIGRAVITY_COMMAND
ANTHROPIC_BASE_URL CLAUDE_COMMAND CLAUDE_ARGS CLAUDE_ALLOWED_TOOLS CLAUDE_DISALLOWED_TOOLS CLAUDE_PERMISSION_MODE
CODEX_APPROVAL_POLICY CODEX_AUTO_COMPACT_TOKEN_LIMIT CODEX_BASE_URL CODEX_MODELS CODEX_NETWORK_DISABLED
CODEX_PATH CODEX_SANDBOX_MODE CODEX_VOICE_PREFILL CODEX_WEB_SEARCH_DISABLED
COPILOT_CLI_PATH COPILOT_MAX_CONTEXT_WINDOW_TOKENS COPILOT_MAX_PROMPT_TOKENS COPILOT_MODEL COPILOT_PROVIDER_TYPE COPILOT_TURN_TIMEOUT_MS
COPILOT_PROVIDER_BASE_URL COPILOT_PROVIDER_WIRE_API COPILOT_BUFFER_EXHAUSTION_THRESHOLD COPILOT_BACKGROUND_COMPACTION_THRESHOLD
GROWTH_ACCEPTANCE_JSON GROWTH_ADMIN_IDS GROWTH_AUTO_APPLY GROWTH_AUTO_ROLLBACK
GROWTH_CHAT_URL GROWTH_CRON GROWTH_CURIOSITY_ENABLED GROWTH_ENABLED GROWTH_EVALUATION
GROWTH_INPUT_USD_PER_MILLION GROWTH_MODEL GROWTH_OBJECTIVES
GROWTH_OUTPUT_USD_PER_MILLION GROWTH_PROJECTS_ENABLED GROWTH_PUSH GROWTH_REFLECT_WITH_AI
GROWTH_REPOSITORY GROWTH_RESEARCH_URL GROWTH_SOURCE_ENABLED GROWTH_SOURCE_OBJECTIVE
GROWTH_TIMEZONE GROWTH_TRAINING_ENABLED`.split(/\s+/).concat(growthLimitKeys));

/** The Irodori service exposes models and audio/speech under /v1. */
export function voiceApiBaseUrl(value: string): string {
  if (/^https?:\/\/[^\s\\/?#@]+\/v1\/?$/i.test(value) && URL.canParse(value)) {
    const url = new URL(value);
    if (url.pathname === '/v1' || url.pathname === '/v1/') return url.origin + '/v1';
  }
  throw new Error('Invalid VOICE_API_BASE_URL');
}

// Node timers outside the signed 32-bit range fire almost immediately.
const maxTimerMs = 2_147_483_647;
export const providerRetryDelayMs = 2_000;

function integerSetting(env: NodeJS.ProcessEnv, key: string, initial: number, min: number, max: number) {
  const value = env[key];
  if (value === undefined) return initial;
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < min || n > max) {
    throw new Error(`Invalid ${key} (expected ${min}–${max})`);
  }
  return n;
}

export function voiceSilenceMs(env: NodeJS.ProcessEnv = process.env) {
  return integerSetting(env, 'VOICE_SILENCE_MS', 300, 100, 5000);
}

export function copilotTurnTimeout(env: NodeJS.ProcessEnv = process.env) {
  return integerSetting(env, 'COPILOT_TURN_TIMEOUT_MS', 600_000, 1, maxTimerMs);
}

export function userResponseTimeout(env: NodeJS.ProcessEnv = process.env) {
  return integerSetting(env, 'USER_RESPONSE_TIMEOUT_MS', 300_000, 1, maxTimerMs);
}

export function maxProviderAttempts(env: NodeJS.ProcessEnv = process.env) {
  // MAX_RETRIES includes the first attempt. Only retries have a linear delay.
  return integerSetting(env, 'MAX_RETRIES', 5, 1, Math.floor(maxTimerMs / providerRetryDelayMs) + 1);
}

export function validatePolicy(input: unknown): Record<string, string> {
  const data = z.record(z.string(), z.string()).parse(input);
  for (const [key, value] of Object.entries(data)) {
    if (!policyKeys.has(key)) throw new Error('Unsupported policy key: ' + key);
    if (value.includes('\0')) throw new Error('Invalid policy value: ' + key);
  }
  if (data.AGENT_PROVIDER) z.enum(providers).parse(data.AGENT_PROVIDER);
  if (data.VOICE_ENABLED !== undefined) z.enum(['0', '1']).parse(data.VOICE_ENABLED);
  if (data.CODEX_VOICE_PREFILL !== undefined) z.enum(['0', '1']).parse(data.CODEX_VOICE_PREFILL);
  voiceSilenceMs(data);
  localVoiceModel(data);
  copilotTurnTimeout(data);
  userResponseTimeout(data);
  maxProviderAttempts(data);
  if (data.VOICE_API_BASE_URL !== undefined) data.VOICE_API_BASE_URL = voiceApiBaseUrl(data.VOICE_API_BASE_URL);
  if (data.VOICE_API_VOICE !== undefined) apiVoice.parse(data.VOICE_API_VOICE);
  if (data.RESPONSE_MODE) responseMode.parse(data.RESPONSE_MODE);
  if (data.SESSION_SCOPE) sessionScope.parse(data.SESSION_SCOPE);
  if (data.COPILOT_PROVIDER_WIRE_API !== undefined) z.enum(['completions', 'responses']).parse(data.COPILOT_PROVIDER_WIRE_API);
  if (data.GROWTH_EVALUATION) z.enum(['smallest', 'speed']).parse(data.GROWTH_EVALUATION);
  for (const key of growthLimitKeys) growthLimit(data, key);
  if (data.ACP_STATE_SUBDIR && !botId.test(data.ACP_STATE_SUBDIR)) throw new Error('Invalid ACP_STATE_SUBDIR');
  for (const key of ['BOT_ADMIN_IDS', 'GROWTH_ADMIN_IDS']) {
    if (data[key] && data[key].split(',').some(id => !/^\d{1,20}$/.test(id.trim()))) throw new Error('Invalid ' + key);
  }
  return data;
}

export function listBots(root = process.cwd()): string[] {
  const dir = workspacePath(root, '.kaede');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(f => f.isDirectory() && botId.test(f.name) && fs.existsSync(path.join(dir, f.name, 'policy.json')))
    .map(f => f.name).sort();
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
function botSettings(root: string, agent: string) {
  const opened = new Map<string, number>();
  function open(name: string) {
    const file = workspacePath(root, path.join('.kaede', agent, name));
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    opened.set(file, fd);
    return fd;
  }
  try {
    const policy = open('policy.json');
    const credentials = open('.env');
    if (pendingManagement(root, agent)) throw new Error('Bot management pending. Run doctor before starting.');
    for (const [file, fd] of opened) {
      const held = fs.fstatSync(fd, { bigint: true });
      const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!held.isFile() || held.nlink !== 1n || held.dev !== current?.dev || held.ino !== current?.ino) {
        throw new Error('Bot settings changed during startup. Retry after management finishes.');
      }
    }
    return {
      policy: fs.readFileSync(policy, 'utf8'),
      credentials: fs.readFileSync(credentials, 'utf8'),
    };
  } finally {
    for (const fd of opened.values()) fs.closeSync(fd);
  }
}

export function resolveBotEnv(agent: string, base: NodeJS.ProcessEnv = process.env, root = process.cwd()): NodeJS.ProcessEnv {
  if (!botId.test(agent)) throw new Error('Invalid AGENT');
  const settings = botSettings(root, agent);
  const credentials = parseEnv(settings.credentials);
  if (Object.keys(credentials).some(k => !isSecretKey(k))) throw new Error('Invalid key in bot credentials');
  const state = path.resolve(root, '.kaede', agent);
  return {
    ...systemEnvironment(base), ...validatePolicy(JSON.parse(settings.policy)), ...credentials,
    AGENT: agent, AGENT_NAME: agent,
    WORKSPACE_DIR: path.resolve(root, 'workspace', agent), CONFIG_DIR: state,
    TEMPORARY_DIR: path.join(state, 'tmp'),
  };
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
  return botPaths({ AGENT_NAME: id, WORKSPACE_DIR: path.join('workspace', id) }, root);
}

export function assertAvailableWorkspace(dir: string, excludeAgent?: string, root = process.cwd(), state = false) {
  const target = storageRoot(path.resolve(root, dir), state);
  for (const id of listBots(root)) {
    if (id === excludeAgent) continue;
    const paths = registeredPaths(id, root);
    if (Object.values(paths).some(other => overlaps(target, other))) {
      throw new Error('Bot directory overlaps ' + id + '. Choose separate directories before continuing.');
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
    scope: sessionScope.parse(env.SESSION_SCOPE || sessionScope.options[0]),
  };
}

/** Resolve once in the launcher. SDKs and embedded MCP tools use the same selection. */
export function loadBotEnvironment() {
  const id = process.env.AGENT?.trim();
  if (!id) throw new Error('Set AGENT to a bot name from npm run list.');
  let env: NodeJS.ProcessEnv;
  try { env = resolveBotEnv(id); }
  catch { throw new Error('Invalid or incomplete bot settings. Check the bot name and run doctor before starting.'); }
  runtimeConfig(env);
  const names = listBots();
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env, { KAEDE_BOT_LIST: JSON.stringify(names) });
}
