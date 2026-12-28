import { workspacePath } from '../core/workspace_paths.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { Readable, Writable } from 'stream';
import * as acp from '@agentclientprotocol/sdk';
import { BaseProvider, asJsonObject, normalizeToolName } from './provider.js';
import type { ContextUsageInfo, JsonObject, ProviderOptions } from './provider.js';
import { logger } from '../core/logger.js';
import { loadPermissionConfig, type PermissionConfig, type PermissionKind } from '../core/permissions.js';
import { getConfiguredTemporaryDir } from '../core/temporary_dir.js';

const DEFAULT_TEMPORARY_DIR = path.resolve(getConfiguredTemporaryDir());
const sessionMethods = acp.methods.agent.session;

export type SessionOpenResponse = acp.NewSessionResponse | acp.LoadSessionResponse;

function modelSelector(response: SessionOpenResponse) {
  return response.configOptions?.find(
    (option): option is acp.SessionConfigOption & { type: 'select' } =>
      option.id === 'model' && option.type === 'select',
  );
}

export interface PersistedSessionState {
  sessionId: string;
  currentModel?: string;
}

export interface ToolSnapshot {
  kind?: acp.ToolKind | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  status?: acp.ToolCallStatus | null;
  title?: string | null;
}

function truncate(value: string, max = 120): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function readStringProperty(source: JsonObject, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

const KNOWN_TOOL_NAMES = [
  'send_message', 'ask_user', 'get_messages', 'get_channels', 'report_intent',
  'write_func', 'read_func', 'delete_func', 'run_func', 'list_funcs',
  'add_schedule', 'list_schedules', 'remove_schedule',
  'web_fetch', 'web_search', 'glob', 'grep', 'view', 'edit', 'bash',
];

function detectToolNameFromText(text: string): string | null {
  const tokens = text.match(/\b([a-z_][a-z0-9_]*)\b/gi);
  if (!tokens) return null;
  for (const token of tokens) {
    const stripped = normalizeToolName(token);
    if (KNOWN_TOOL_NAMES.includes(stripped)) {
      return stripped === 'web_search' ? 'web_fetch' : stripped;
    }
  }
  return null;
}

function readToolNameFromPayload(value: unknown, depth = 0): string | null {
  if (depth > 2 || value == null) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = readToolNameFromPayload(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const record = asJsonObject(value);
  if (!record) return null;
  const named = readStringProperty(record, 'toolName', 'tool', 'name', 'command');
  if (named) return named;
  for (const entry of Object.values(record)) {
    const found = readToolNameFromPayload(entry, depth + 1);
    if (found) return found;
  }
  return null;
}

function detectToolNameFromPayload(value: unknown, depth = 0): string | null {
  if (depth > 2 || value == null) return null;
  if (typeof value === 'string') return detectToolNameFromText(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const detected = detectToolNameFromPayload(item, depth + 1);
      if (detected) return detected;
    }
    return null;
  }
  const record = asJsonObject(value);
  if (record) {
    const named = readStringProperty(record, 'toolName', 'tool', 'name', 'command');
    if (named) {
      const stripped = normalizeToolName(named);
      const detected = detectToolNameFromText(stripped);
      if (detected) return detected;
      return stripped;
    }
    for (const entry of Object.values(record)) {
      const detected = detectToolNameFromPayload(entry, depth + 1);
      if (detected) return detected;
    }
  }
  return null;
}

function buildDiscordMcpServer(sessionKey: string): acp.McpServerStdio {
  const repoRoot = path.resolve(process.cwd());
  const agent = process.env.AGENT || process.env.AGENT_NAME || '';
  const env: acp.EnvVariable[] = [
    { name: 'KAEDE_SESSION_KEY', value: sessionKey },
    { name: 'TEMPORARY_DIR', value: getConfiguredTemporaryDir() },
  ];
  if (agent) env.push({ name: 'AGENT', value: agent });
  if (process.env.PATH) env.push({ name: 'PATH', value: process.env.PATH });
  if (process.env.HOME) env.push({ name: 'HOME', value: process.env.HOME });

  return {
    name: 'discord',
    command: 'npm',
    args: ['run', '--silent', '--prefix', repoRoot, 'mcp'],
    env,
  };
}

function getSessionStateFilePath(subdir: string, sessionKey: string): string {
  const safe = encodeURIComponent(sessionKey);
  return path.join(DEFAULT_TEMPORARY_DIR, subdir, `${safe}.json`);
}

export interface AcpSpawnConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /** Tag used in log lines. Defaults to the basename of `command`. */
  logTag?: string;
}

function formatSpawnError(command: string, err: unknown): Error {
  const error = err instanceof Error ? err : new Error(String(err));
  const code = (error as Error & { code?: string }).code;
  if (code === 'ENOENT') {
    return new Error(`ACP CLI not found (tried: ${command}).`);
  }
  return new Error(`Failed to start ACP CLI (${command}): ${error.message}`);
}

const liveAcpChildren = new Set<ChildProcessWithoutNullStreams>();
let killAllHookInstalled = false;

function installKillAllHook(): void {
  if (killAllHookInstalled) return;
  killAllHookInstalled = true;
  const killAll = () => {
    for (const child of liveAcpChildren) {
      killProcessGroup(child, 'SIGKILL');
    }
    liveAcpChildren.clear();
  };
  process.on('exit', killAll);
}

function trackAcpChild(child: ChildProcessWithoutNullStreams): void {
  installKillAllHook();
  liveAcpChildren.add(child);
}

function untrackAcpChild(child: ChildProcessWithoutNullStreams): void {
  liveAcpChildren.delete(child);
}

/** Force-kill every tracked ACP child and its pgroup. Used on hard shutdown. */
export function killAllAcpChildren(): void {
  for (const child of liveAcpChildren) {
    killProcessGroup(child, 'SIGKILL');
  }
  liveAcpChildren.clear();
}

/**
 * Send a signal to the child's whole process group when possible (so MCP
 * servers / grandchildren spawned by the ACP CLI are also killed). Falls back
 * to a direct child kill when the pgroup is unknown.
 */
function killProcessGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (!child.pid || child.exitCode !== null || child.killed) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* ignore */ }
  }
}

/**
 * Terminate an ACP child cleanly: close stdin, send SIGTERM to the process
 * group, then SIGKILL after a grace period if it is still alive. Resolves
 * when the child has exited (or after the kill timeout).
 */
async function terminateAcpChild(
  child: ChildProcessWithoutNullStreams,
  graceMs = 3000,
): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    untrackAcpChild(child);
    return;
  }
  try { child.stdin.end(); } catch { /* ignore */ }
  killProcessGroup(child, 'SIGTERM');

  await new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      killProcessGroup(child, 'SIGKILL');
    }, graceMs);
    timer.unref?.();
    const finalTimer = setTimeout(() => resolve(), graceMs + 2000);
    finalTimer.unref?.();
    child.once('exit', () => {
      clearTimeout(timer);
      clearTimeout(finalTimer);
      resolve();
    });
  });
  untrackAcpChild(child);
}

type AcpClient = Pick<AcpProvider, 'requestPermission' | 'sessionUpdate'>
  & Partial<Pick<AcpProvider, 'readTextFile' | 'writeTextFile'>>;

interface AcpProcess {
  child: ChildProcessWithoutNullStreams;
  connection: acp.ClientConnection;
  capabilities: acp.AgentCapabilities;
}

async function closeAcpProcess({ child, connection }: AcpProcess): Promise<void> {
  connection.close();
  await terminateAcpChild(child);
}

export async function spawnAcpConnection(client: AcpClient, config: AcpSpawnConfig): Promise<AcpProcess> {
  const { fs: fileMethods, session } = acp.methods.client;
  const app = acp.client()
    .onRequest(session.requestPermission, ({ params }) => client.requestPermission(params))
    .onNotification(session.update, ({ params }) => client.sessionUpdate(params));
  const read = client.readTextFile?.bind(client);
  const write = client.writeTextFile?.bind(client);
  if (read) app.onRequest(fileMethods.readTextFile, ({ params }) => read(params));
  if (write) app.onRequest(fileMethods.writeTextFile, ({ params }) => write(params));

  const tag = config.logTag || path.basename(config.command);
  const child = spawn(config.command, config.args, {
    cwd: config.cwd,
    env: config.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  });

  trackAcpChild(child);
  child.once('exit', () => untrackAcpChild(child));

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    const text = String(chunk).trim();
    if (text) logger.log(`[${tag}] ${text}`);
  });

  child.once('exit', (code, signal) => {
    logger.log(`[${tag}] process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
  });

  const spawnError = new Promise<never>((_, reject) => {
    child.once('error', err => reject(formatSpawnError(config.command, err)));
  });

  let connection: acp.ClientConnection | undefined;
  try {
    connection = app.connect(acp.ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ));
    const init = await Promise.race([
      connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: !!read, writeTextFile: !!write } },
        clientInfo: { name: 'kaede', version: '1.0.0' },
      }, { cancellationSignal: AbortSignal.timeout(30_000), stopWaitingOnCancel: true }),
      spawnError,
    ]);
    if (init.protocolVersion !== acp.PROTOCOL_VERSION) {
      throw new Error(`Unsupported ACP protocol version: ${init.protocolVersion}`);
    }
    return { child, connection, capabilities: init.agentCapabilities ?? {} };
  } catch (err) {
    connection?.close();
    await terminateAcpChild(child);
    throw err;
  }
}

/**
 * Generic ACP-based provider. Handles connection lifecycle, session
 * persistence, MCP tool trust, file IO, status/usage forwarding. Subclasses
 * provide the CLI command, environment and session defaults.
 */
export abstract class AcpProvider extends BaseProvider {
  private active?: AcpProcess;
  protected sessionId: string | null = null;
  protected currentModelId = '';
  protected currentModeId = '';
  protected currentUsage: ContextUsageInfo | null = null;
  protected currentAbort = false;

  protected readonly cwd = path.resolve(this.context.workspaceDir);
  protected readonly toolSnapshots = new Map<string, ToolSnapshot>();
  protected readonly permissionConfig: PermissionConfig = loadPermissionConfig();

  /** CLI binary path (e.g. "agy"). */
  protected abstract resolveCommand(): string;
  /** CLI args including the ACP entrypoint flag. */
  protected abstract buildArgs(): string[];
  /** Subdirectory under TEMPORARY_DIR for session state files. */
  protected abstract getStateSubdir(): string;
  /** Optional default approval mode (e.g. "default", "yolo"). */
  protected getApprovalMode(): string {
    return 'default';
  }
  /** Optional context window for older peers without usage_update notifications. */
  protected getContextWindow?(_modelId: string): number;
  /** Extra environment vars on top of the spawned process's PATH/HOME etc. */
  protected getProviderEnv(): Record<string, string> {
    return {};
  }
  /** MCP servers to attach to each ACP session. */
  protected getMcpServers(): acp.McpServerStdio[] {
    return [buildDiscordMcpServer(this.context.sessionKey)];
  }
  /** Permission-prompt heading. */
  protected getPermissionPromptHeading(): string {
    return `${this.getDisplayName()} がこの操作の許可を求めています。`;
  }

  override async getContextUsage(): Promise<ContextUsageInfo | null> {
    return this.currentUsage;
  }

  sendToTerminal(text: string): void {
    if (text.includes('\u0003')) {
      if (this.sessionId && this.active && !this.currentAbort) {
        this.currentAbort = true;
        void this.active.connection.agent.notify(sessionMethods.cancel, { sessionId: this.sessionId }).catch(err => {
          logger.error(`[${this.name}] Failed to cancel prompt:`, err);
        }).finally(() => {
          this.currentAbort = false;
        });
      }
      return;
    }
    super.sendToTerminal(text);
  }

  async dispose(): Promise<void> {
    await this.shutdownConnection();
    super.dispose();
  }

  override async deleteSession(): Promise<void> {
    if (this.active?.capabilities.sessionCapabilities?.close && this.sessionId) {
      try {
        await this.active.connection.agent.request(sessionMethods.close, { sessionId: this.sessionId });
      } catch (err) {
        logger.log('[' + this.name + '] Best-effort session close failed: ' + (err instanceof Error ? err.message : String(err)));
      }
    }
    await this.shutdownConnection();
    this.sessionId = null;
    this.currentModelId = '';
    this.currentUsage = null;
    await this.clearPersistedSessionState();
  }

  async setModel(): Promise<void> {
    // McpAgent supplies the selected model on the next turn, including /model overrides.
  }

  async sendPrompt(prompt: string, options?: ProviderOptions): Promise<void> {
    try {
      const active = await this.ensureConnection();
      await this.ensureSession(active, options);

      if (!this.sessionId) {
        throw new Error(`${this.name} ACP session was not created.`);
      }

      const previousUsage = this.currentUsage;
      const response = await active.connection.agent.request(sessionMethods.prompt, {
        sessionId: this.sessionId,
        prompt: [{ type: 'text', text: prompt }],
      });

      if (response.stopReason === 'cancelled') {
        throw new Error(`${this.name} prompt cancelled`);
      }

      // Older ACP peers only report usage in the prompt result. Prefer usage_update.
      if (this.currentUsage === previousUsage && this.getContextWindow && 'usage' in response) {
        const used = asJsonObject(response.usage)?.totalTokens;
        if (typeof used === 'number') this.updateUsage(used, this.getContextWindow(this.currentModelId));
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const lower = message.toLowerCase();
      if (lower.includes('api key') || lower.includes('authentication')) {
        throw new Error(`${this.name} authentication failed: ${message}`);
      }
      throw err instanceof Error ? err : new Error(message);
    } finally {
      this.toolSnapshots.clear();
      this.context.messenger.clearStatus();
      this.context.messenger.stopTyping();
    }
  }

  async requestPermission(
    params: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    if (this.isTrustedMcpTool(params.toolCall) || this.isAutoApproved(params.toolCall)) {
      const auto = params.options.find(option => option.kind === 'allow_always')
        ?? params.options.find(option => option.kind === 'allow_once')
        ?? params.options[0];
      if (auto) {
        return { outcome: { outcome: 'selected', optionId: auto.optionId } };
      }
    }

    const toolName = this.describeToolName(params.toolCall);
    const detail = this.describeToolDetail(toolName, params.toolCall);
    const choices = params.options.map(option => option.name);
    const prompt = [
      this.getPermissionPromptHeading(),
      `**${toolName}**${detail ? `\n${detail}` : ''}`,
    ].join('\n\n');

    try {
      const { answer } = await this.context.messenger.requestUserInput(prompt, choices, false);
      const selected = params.options.find(option => option.name === answer)
        ?? params.options.find(option => option.kind === 'reject_once')
        ?? params.options[0];

      if (!selected) return { outcome: { outcome: 'cancelled' } };

      return {
        outcome: { outcome: 'selected', optionId: selected.optionId },
      };
    } catch (err) {
      logger.error(`[${this.name}] Permission prompt failed:`, err);
      return { outcome: { outcome: 'cancelled' } };
    }
  }

  async sessionUpdate(params: acp.SessionNotification): Promise<void> {
    const update = params.update;

    switch (update.sessionUpdate) {
      case 'plan':
      case 'agent_thought_chunk':
        this.context.messenger.setStatus(this.formatToolStatus('report_intent'));
        return;

      case 'usage_update':
        this.updateUsage(update.used, update.size);
        return;

      case 'current_mode_update':
        this.currentModeId = update.currentModeId;
        return;

      case 'tool_call':
        this.toolSnapshots.set(update.toolCallId, {
          kind: update.kind,
          rawInput: update.rawInput,
          rawOutput: update.rawOutput,
          status: update.status,
          title: update.title,
        });
        this.handleToolProgress(update);
        return;

      case 'tool_call_update': {
        const snapshot = this.toolSnapshots.get(update.toolCallId) ?? {};
        const merged: ToolSnapshot = {
          kind: update.kind ?? snapshot.kind,
          rawInput: update.rawInput ?? snapshot.rawInput,
          rawOutput: update.rawOutput ?? snapshot.rawOutput,
          status: update.status ?? snapshot.status,
          title: update.title ?? snapshot.title,
        };
        this.toolSnapshots.set(update.toolCallId, merged);
        this.handleToolProgress(merged);
        return;
      }

      default:
        return;
    }
  }

  async readTextFile(params: acp.ReadTextFileRequest): Promise<acp.ReadTextFileResponse> {
    const targetPath = this.validateFilePath(params.path);

    let content: string;
    try {
      content = await fs.readFile(targetPath, 'utf8');
    } catch {
      throw acp.RequestError.resourceNotFound(targetPath);
    }

    const line = params.line ?? 1;
    const limit = params.limit ?? null;
    if (line <= 1 && limit == null) return { content };

    const lines = content.split(/\r?\n/);
    const start = Math.max(0, line - 1);
    const end = limit == null ? lines.length : Math.max(start, start + limit);
    return { content: lines.slice(start, end).join('\n') };
  }

  async writeTextFile(params: acp.WriteTextFileRequest): Promise<acp.WriteTextFileResponse> {
    const targetPath = this.validateFilePath(params.path);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, params.content, 'utf8');
    return {};
  }

  protected getProcessEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value === 'string') env[key] = value;
    }
    env.PATH = process.env.PATH ?? '';
    env.HOME = process.env.HOME ?? '';
    env.USER = process.env.USER ?? '';
    env.SHELL = process.env.SHELL ?? '/bin/bash';
    env.TERM = 'dumb';
    env.FORCE_COLOR = '0';
    env.CLICOLOR = '0';
    env.NO_COLOR = '1';
    Object.assign(env, this.getProviderEnv());
    return env;
  }

  protected async ensureConnection(): Promise<AcpProcess> {
    if (this.active && !this.active.connection.signal.aborted) return this.active;
    if (this.active) {
      await this.shutdownConnection();
      this.sessionId = null;
    }
    this.active = await spawnAcpConnection(this, {
      command: this.resolveCommand(),
      args: this.buildArgs(),
      env: this.getProcessEnv(),
      cwd: this.cwd,
      logTag: this.name,
    });
    return this.active;
  }

  protected async ensureSession(
    { connection: { agent }, capabilities }: AcpProcess,
    options?: ProviderOptions,
  ): Promise<void> {
    if (!this.sessionId) {
      const persisted = capabilities.loadSession ? await this.loadPersistedSessionState() : null;
      const params: acp.NewSessionRequest = {
        cwd: this.cwd,
        mcpServers: this.getMcpServers(),
      };

      if (persisted?.sessionId) {
        try {
          const response = await agent.request(sessionMethods.load, { ...params, sessionId: persisted.sessionId });
          this.sessionId = persisted.sessionId;
          this.applySessionMetadata(response, persisted.currentModel);
          logger.log(`[${this.name}] Loaded ACP session ${this.sessionId}`);
        } catch (err) {
          logger.log(`[${this.name}] Failed to load saved ACP session, creating a new one: ${(err as Error).message}`);
          await this.clearPersistedSessionState();
        }
      }

      if (!this.sessionId) {
        const response = await agent.request(sessionMethods.new, params);
        this.sessionId = response.sessionId;
        this.applySessionMetadata(response);
        await this.persistSessionState();
        logger.log(`[${this.name}] Created ACP session ${this.sessionId}`);
      }
    }

    await this.applySessionOptions(agent, options);
  }

  protected applySessionMetadata(response: SessionOpenResponse, savedModel = ''): void {
    this.currentModeId = response.modes?.currentModeId ?? 'default';
    this.currentModelId = modelSelector(response)?.currentValue ?? savedModel;
  }

  protected async applySessionOptions(
    agent: acp.ClientContext,
    options?: ProviderOptions,
  ): Promise<void> {
    if (!this.sessionId) return;

    const targetMode = this.getApprovalMode().trim();
    if (targetMode && targetMode !== this.currentModeId) {
      await agent.request(sessionMethods.setMode, {
        sessionId: this.sessionId,
        modeId: targetMode,
      });
      this.currentModeId = targetMode;
    }

    const targetModel = options?.model?.trim();
    if (targetModel && targetModel !== this.currentModelId) {
      await agent.request(sessionMethods.setConfigOption, {
        sessionId: this.sessionId,
        configId: 'model',
        value: targetModel,
      });
      this.currentModelId = targetModel;
      await this.persistSessionState();
    }
  }

  private updateUsage(used: number, max: number): void {
    this.currentUsage = {
      totalTokens: used,
      maxTokens: max,
      percentage: max > 0 ? Math.round((used / max) * 1000) / 10 : 0,
      model: this.currentModelId || undefined,
      categories: [],
    };
  }

  protected async shutdownConnection(): Promise<void> {
    const active = this.active;
    this.active = undefined;
    if (active) await closeAcpProcess(active);
  }

  protected handleToolProgress(update: ToolSnapshot): void {
    if (update.status === 'failed') this.context.messenger.onToolFailure?.();
    const toolName = this.describeToolName(update);
    const detail = this.describeToolDetail(toolName, update);

    if (toolName === 'send_message') {
      this.context.messenger.stopTyping();
    }

    this.context.messenger.setStatus(this.formatToolStatus(toolName, detail || undefined));
  }

  protected isTrustedMcpTool(update: ToolSnapshot): boolean {
    const rawName = readToolNameFromPayload(update.rawInput)
      || readToolNameFromPayload(update.rawOutput)
      || '';
    if (rawName.startsWith('discord__')
      || rawName.startsWith('discord.')
      || rawName.startsWith('discord:')
      || rawName.startsWith('mcp__discord__')) {
      return true;
    }
    const title = update.title || '';
    return /\(discord MCP Server\)/i.test(title);
  }

  protected isAutoApproved(update: ToolSnapshot): boolean {
    if (this.permissionConfig.approveAll) return true;
    const kind = this.mapToolKindToPermission(update);
    if (!kind) return false;
    return this.permissionConfig.autoApprove.has(kind);
  }

  protected mapToolKindToPermission(update: ToolSnapshot): PermissionKind | null {
    switch (update.kind) {
      case 'execute': return 'shell';
      case 'read': return 'read';
      case 'search': return 'read';
      case 'edit':
      case 'delete':
      case 'move': return 'write';
      case 'fetch': return 'url';
      case 'think':
      case 'switch_mode': return null;
      case 'other':
      default: {
        const rawName = readToolNameFromPayload(update.rawInput)
          || readToolNameFromPayload(update.rawOutput)
          || '';
        return rawName ? 'mcp' : 'custom-tool';
      }
    }
  }

  protected describeToolName(update: ToolSnapshot): string {
    const explicitName = detectToolNameFromPayload(update.rawInput)
      || detectToolNameFromPayload(update.rawOutput)
      || detectToolNameFromText(update.title || '');

    if (explicitName) return this.normalizeToolName(explicitName);

    switch (update.kind) {
      case 'execute': return 'bash';
      case 'read': return 'view';
      case 'edit':
      case 'delete':
      case 'move': return 'edit';
      case 'search': return 'grep';
      case 'fetch': return 'web_fetch';
      case 'think':
      case 'switch_mode':
      case 'other':
      default: return 'report_intent';
    }
  }

  protected describeToolDetail(toolName: string, update: ToolSnapshot): string {
    const input = this.extractDetailSource(update.rawInput);
    if (input) {
      return this.formatToolDetail(toolName, input);
    }
    return truncate(update.title || '');
  }

  protected extractDetailSource(value: unknown): JsonObject | null {
    const record = asJsonObject(value);
    if (!record) return null;
    const args = asJsonObject(record.arguments);
    return args ?? record;
  }

  protected validateFilePath(targetPath: string): string {
    if (!path.isAbsolute(targetPath)) {
      throw new acp.RequestError(-32602, `ACP file paths must be absolute: ${targetPath}`);
    }
    try {
      return workspacePath(this.cwd, targetPath);
    } catch {
      throw new acp.RequestError(-32602, 'Path outside the allowed workspace');
    }
  }

  protected async loadPersistedSessionState(): Promise<PersistedSessionState | null> {
    try {
      const raw = await fs.readFile(getSessionStateFilePath(this.getStateSubdir(), this.context.sessionKey), 'utf8');
      return JSON.parse(raw) as PersistedSessionState;
    } catch {
      return null;
    }
  }

  protected async persistSessionState(): Promise<void> {
    if (!this.sessionId) return;
    const filePath = getSessionStateFilePath(this.getStateSubdir(), this.context.sessionKey);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify({
      sessionId: this.sessionId,
      currentModel: this.currentModelId || undefined,
    }), 'utf8');
  }

  protected async clearPersistedSessionState(): Promise<void> {
    try {
      await fs.unlink(getSessionStateFilePath(this.getStateSubdir(), this.context.sessionKey));
    } catch {
      /* ignore */
    }
  }
}

/**
 * Helper for static `listModels()` implementations: spawns a throwaway ACP
 * session, calls `newSession`, and returns the model list (or empty on failure).
 */
export async function listAcpModels(
  config: AcpSpawnConfig,
): Promise<Array<{ id: string; displayName: string; description: string }>> {
  let active: AcpProcess | undefined;
  try {
    active = await spawnAcpConnection({
      async requestPermission() { return { outcome: { outcome: 'cancelled' } }; },
      async sessionUpdate() {},
    }, config);
    const response = await active.connection.agent.request(sessionMethods.new, {
      cwd: config.cwd,
      mcpServers: [],
    });
    const options = modelSelector(response)?.options ?? [];
    const models = options.flatMap(opt => 'value' in opt ? [opt] : opt.options);

    return models.map(model => ({
      id: model.value, displayName: model.name,
      description: model.description ?? '',
    }));
  } catch (err) {
    logger.error(`[${config.logTag || 'acp'}] Failed to list models via ACP:`, err);
    return [];
  } finally {
    if (active) await closeAcpProcess(active);
  }
}

/** Fresh text-only request, without the bot's filesystem callbacks, MCP or persistent session. */
export async function requestAcpText(config: AcpSpawnConfig, prompt: string, model?: string, signal?: AbortSignal): Promise<string> {
  let result = '';
  let sessionId: string;
  const active = await spawnAcpConnection({
    async requestPermission() { return { outcome: { outcome: 'cancelled' } }; },
    async sessionUpdate(params) {
      const { update } = params;
      if (params.sessionId === sessionId && update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
        result += update.content.text;
      }
    },
  }, config);
  try {
    const agent = active.connection.agent;
    const timeout = { cancellationSignal: signal ?? AbortSignal.timeout(90_000), stopWaitingOnCancel: true };
    const session = await agent.request(sessionMethods.new, { cwd: config.cwd, mcpServers: [] }, timeout);
    sessionId = session.sessionId;
    if (model && modelSelector(session)?.currentValue !== model) {
      await agent.request(sessionMethods.setConfigOption, { sessionId, configId: 'model', value: model }, timeout);
    }
    const reply = await agent.request(sessionMethods.prompt, {
      sessionId, prompt: [{ type: 'text', text: prompt }],
    }, timeout);
    if (reply.stopReason !== 'end_turn') throw new Error('Incomplete ACP response');
    return result;
  } finally {
    await closeAcpProcess(active);
  }
}
