import { CodexAppServer, usesCustomCodexEndpoint } from './codex_app_server.js';
import { listenForCodexInput } from './codex_steering.js';
import { buildIncomingMessagePrompt, discordInstructions } from '../core/prompt_helpers.js';
import { providerLaunch } from '../security/provider.js';
import { discordMcp } from '../mcp/bridge.js';
import path from 'path';
import {
  Codex,
  type ApprovalMode,
  type CodexOptions,
  type CommandExecutionItem,
  type FileChangeItem,
  type McpToolCallItem,
  type SandboxMode,
  type Thread,
  type ThreadEvent,
  type ThreadItem,
  type ThreadOptions,
  type WebSearchItem,
} from '@openai/codex-sdk';
import { BaseProvider, asJsonObject } from './provider.js';
import type { JsonObject, ProviderContext, ProviderOptions, ReasoningEffort } from './provider.js';
import { logger } from '../core/logger.js';
import { codexModelIds } from '../core/model_choices.js';
import { effortChoices, resolveEffort } from '../core/reasoning.js';
import { sessionFile, readSessionFile, writeSessionFile, removeSessionFile } from './session_state.js';

const THREAD_STATE_DIRNAME = 'codex-threads';

function canUseAppServer(options: ThreadOptions, config: CodexOptions['config']) {
  return !usesCustomCodexEndpoint(process.env, config) && options.approvalPolicy !== 'on-failure';
}

export function codexAuthOptions(env = process.env, growthDir?: string): CodexOptions {
  const launch = providerLaunch('codex', env.CODEX_PATH, env, growthDir);
  return {
    ...(env.CODEX_PATH ? { codexPathOverride: env.CODEX_PATH } : {}),
    ...(launch ? { codexPathOverride: launch.command, env: launch.env } : {}),
    ...(env.CODEX_BASE_URL ? { baseUrl: env.CODEX_BASE_URL } : {}),
    ...(env.CODEX_API_KEY ? { apiKey: env.CODEX_API_KEY } : {}),
  };
}

export function codexExtraConfig(env: NodeJS.ProcessEnv, scope: 'chat' | 'inference'): NonNullable<CodexOptions['config']> {
  const config = JSON.parse(env.CODEX_CONFIG_JSON?.trim() || '{}');
  if (!config || typeof config !== 'object' || Array.isArray(config)) return {};
  if (scope === 'chat') return config;

  // Disposable inference shares endpoint settings, never chat tools or history.
  const { openai_base_url, model_provider, model_providers } = config;
  return { openai_base_url, model_provider, model_providers };
}

function parsePositiveIntegerEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;

  const value = Number(raw);
  if (Number.isInteger(value) && value > 0) return value;

  logger.log(`[codex] Ignoring invalid ${name}=${raw}; expected a positive integer.`);
  return undefined;
}

export class CodexCodeProvider extends BaseProvider {
  readonly name = 'codex';

  /**
   * Codex SDK does not expose a model-list API (the underlying `codex` CLI
   * has no `models` subcommand). We surface a small static fallback which
   * can be overridden via the `CODEX_MODELS` env var (comma-separated).
   */
  static listModels(): Array<{ id: string; displayName: string; effort: string }> {
    return codexModelIds(process.env.CODEX_MODELS).map(id => ({
      id,
      displayName: id,
      effort: effortChoices('codex').join('/'),
    }));
  }

  private codex?: Codex;
  private appServer?: CodexAppServer;
  private voiceWarmup?: { server: CodexAppServer; ready: boolean; detach(): void };
  private disposed = false;
  private threadId: string | null = null;
  private threadStateLoaded = false;
  private currentAbort?: AbortController;

  protected getIcon(): string {
    return '🟢';
  }

  protected getDisplayName(): string {
    return 'Codex SDK';
  }

  async setModel(): Promise<void> {
    // Each turn rebuilds thread options from latest model; nothing to invalidate.
  }

  sendToTerminal(text: string): void {
    if (text.includes('\u0003') || text.includes('\x03')) {
      this.currentAbort?.abort();
      return;
    }
    super.sendToTerminal(text);
  }

  dispose(): void {
    this.disposed = true;
    this.finishVoiceWarmup();
    this.currentAbort?.abort();
    this.currentAbort = undefined;
    this.appServer?.close();
    this.appServer = undefined;
    super.dispose();
  }

  async deleteSession(): Promise<void> {
    this.dispose();
    await removeSessionFile(sessionFile(THREAD_STATE_DIRNAME, this.context.sessionKey));
    this.threadId = null;
    this.threadStateLoaded = true;
  }

  async warmVoice(signal: AbortSignal, options?: ProviderOptions): Promise<void> {
    if (this.disposed || signal.aborted || this.currentAbort || this.context.messenger.activeRequest ||
      this.voiceWarmup || (this.appServer && !this.appServer.closed)) return;
    const threadOptions = this.buildThreadOptions(options);
    const config = this.buildCodexConfig();
    if (!canUseAppServer(threadOptions, config)) return;

    const start = performance.now();
    const server = new CodexAppServer(codexAuthOptions(), threadOptions.workingDirectory!);
    const cancel = () => this.finishVoiceWarmup();
    const timer = setTimeout(cancel, 30_000).unref();
    const warm = {
      server, ready: false,
      detach() {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
      },
    };
    this.voiceWarmup = warm;
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (!await server.supportsActiveAccount() || this.voiceWarmup !== warm) return;
      const saved = await this.readThreadId();
      if (this.voiceWarmup !== warm) return;
      if (saved) await server.prepareThread(saved, threadOptions, config, 'resume-only');
      if (this.voiceWarmup !== warm) return;
      clearTimeout(timer);
      warm.ready = true;
      logger.log(`[Voice] Codex の事前起動完了 (${Math.round(performance.now() - start)} ms)。`);
    } catch (error) {
      if (this.voiceWarmup === warm) throw error;
    } finally {
      if (!warm.ready && this.voiceWarmup === warm) this.finishVoiceWarmup();
    }
  }

  // A turn needs exclusive access to the stdio reader. Never wait for a pending resume.
  private finishVoiceWarmup(reuse = false): void {
    const warm = this.voiceWarmup;
    if (!warm) return;
    this.voiceWarmup = undefined;
    warm.detach();
    if (reuse && warm.ready && !warm.server.closed) this.appServer = warm.server;
    else warm.server.close();
  }

  async sendPrompt(prompt: string, options?: ProviderOptions): Promise<void> {
    await this.ensureThreadStateLoaded();
    if (this.currentAbort) throw new Error('Codex turn already in progress');
    this.context.messenger.activeRequest?.signal?.throwIfAborted();
    this.finishVoiceWarmup(true);

    const abort = new AbortController();
    this.currentAbort = abort;

    const signal = this.context.messenger.activeRequest?.signal;
    const turnSignal = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal;
    let turnFailed: string | null = null;

    try {
      logger.log(`[${this.name}] Sending turn (thread=${this.threadId ?? 'new'})`);
      for await (const event of this.threadEvents(prompt, this.buildThreadOptions(options), turnSignal)) {
        if (event.type === 'thread.started') {
          this.threadId = event.thread_id;
          await this.persistThreadState();
          continue;
        }
        const stop = this.handleEvent(event);
        if (stop) {
          turnFailed = stop;
          break;
        }
      }
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      this.currentAbort = undefined;
      this.context.messenger.clearStatus();
      this.context.messenger.stopTyping();
    }

    if (turnFailed) {
      throw new Error(turnFailed);
    }
  }

  private async *threadEvents(prompt: string, options: ThreadOptions, signal: AbortSignal) {
    const config = this.buildCodexConfig();
    if (canUseAppServer(options, config)) {
      if (this.appServer?.closed) this.appServer = undefined;
      const server = this.appServer ??= new CodexAppServer(codexAuthOptions(), options.workingDirectory!);
      const close = () => {
        server.close(signal.aborted ? signal.reason : undefined);
        if (this.appServer === server) this.appServer = undefined;
      };
      signal.addEventListener('abort', close, { once: true });
      try {
        signal.throwIfAborted();
        if (await server.supportsActiveAccount()) {
          const request = this.context.messenger.activeRequest;
          let stopListening: (() => void) | undefined;
          try {
            for await (const event of server.events(prompt, this.threadId, options, config)) {
              if (event.type === 'turn.started' && request?.requesterId) {
                stopListening = listenForCodexInput(request, item => buildIncomingMessagePrompt([item], {
                  workspaceDir: this.context.workspaceDir, includeAttachments: true, suffix: discordInstructions('mcp'),
                }), text => server.steer(text));
              }
              yield event;
            }
          } finally {
            stopListening?.();
          }
          return;
        }
      } catch (error) {
        close();
        throw error;
      } finally {
        signal.removeEventListener('abort', close);
      }
      close();
    }
    signal.throwIfAborted();
    const codex = this.getCodex();
    const id = this.threadId;
    if (id) {
      let receivedEvent = false;
      try {
        const thread: Thread = codex.resumeThread(id, options);
        const { events } = await thread.runStreamed(prompt, { signal });
        for await (const event of events) {
          receivedEvent = true;
          yield event;
        }
        return;
      } catch (error) {
        // Never replay a turn after the CLI has started streaming work.
        const missing = `Error: thread/resume: thread/resume failed: no rollout found for thread id ${id} (code -32600)`;
        if (receivedEvent || !(error instanceof Error) || !error.message.trimEnd().endsWith('\n' + missing)) throw error;
        signal.throwIfAborted();
        this.context.messenger.activeRequest?.signal?.throwIfAborted();
        logger.log('[codex] Saved thread not found. Starting a new thread.');
      }
    }
    // Keep the old reference until thread.started supplies its replacement.
    const { events } = await codex.startThread(options).runStreamed(prompt, { signal });
    yield* events;
  }

  private handleEvent(event: ThreadEvent): string | null {
    switch (event.type) {
      case 'turn.started':
        return null;

      case 'turn.completed':
        logger.log(`[${this.name}] Turn completed: in=${event.usage.input_tokens} out=${event.usage.output_tokens} reasoning=${event.usage.reasoning_output_tokens}`);
        return null;

      case 'turn.failed':
        return event.error.message || 'codex turn failed';

      case 'error':
        return event.message || 'codex stream error';

      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        this.handleItem(event.item, event.type);
        return null;
    }

    return null;
  }

  private handleItem(item: ThreadItem, phase: 'item.started' | 'item.updated' | 'item.completed'): void {
    switch (item.type) {
      case 'command_execution': {
        this.markToolStarted();
        const cmd = item as CommandExecutionItem;
        this.context.messenger.setStatus(this.formatToolStatus('bash', cmd.command));
        if (phase === 'item.completed' && typeof cmd.exit_code === 'number' && cmd.exit_code !== 0) {
          this.context.messenger.onToolFailure?.();
        }
        return;
      }

      case 'file_change': {
        this.markToolStarted();
        const fc = item as FileChangeItem;
        const detail = fc.changes.map(c => `${c.kind}:${c.path}`).slice(0, 2).join(', ');
        this.context.messenger.setStatus(this.formatToolStatus('edit', detail));
        return;
      }

      case 'mcp_tool_call': {
        this.markToolStarted();
        const call = item as McpToolCallItem;
        if (phase === 'item.completed' && call.status === 'failed') this.context.messenger.onToolFailure?.();
        const normalized = this.normalizeToolName(call.tool);
        const detail = this.formatToolDetail(normalized, this.coerceArgs(call.arguments));

        if (phase === 'item.started') {
          logger.log(`[${this.name}] mcp tool: ${call.server}/${call.tool}${detail ? ` | ${detail}` : ''}`);
        }

        if (normalized === 'send_message') {
          this.context.messenger.stopTyping();
        }

        this.context.messenger.setStatus(this.formatToolStatus(normalized, detail || undefined));
        return;
      }

      case 'web_search': {
        const ws = item as WebSearchItem;
        this.context.messenger.setStatus(this.formatToolStatus('web_fetch', ws.query));
        return;
      }

      case 'reasoning':
        this.context.messenger.setStatus(this.formatToolStatus('report_intent'));
        return;

      case 'todo_list':
        this.context.messenger.setStatus(this.formatToolStatus('report_intent'));
        return;

      case 'agent_message':
        // Codex may print final agent text outside MCP; we rely on send_message MCP for Discord output.
        return;

      case 'error':
        logger.log(`[${this.name}] item error: ${item.message}`);
        return;
    }
  }

  private coerceArgs(args: unknown): JsonObject {
    return asJsonObject(args) ?? {};
  }

  private getCodex(): Codex {
    if (!this.codex) {
      this.codex = new Codex({
        ...codexAuthOptions(),
        config: this.buildCodexConfig(),
      });
    }
    return this.codex;
  }

  private buildCodexConfig(): NonNullable<CodexOptions['config']> {
    const config: NonNullable<CodexOptions['config']> = {
      // Avoid loading the entire workspace manual a second time.
      project_doc_max_bytes: 0,
      mcp_servers: {
        discord: { ...discordMcp(this.context.sessionKey), default_tools_approval_mode: 'approve' },
      },
    };

    if (process.env.CODEX_CONFIG_JSON) {
      try {
        Object.assign(config, codexExtraConfig(process.env, 'chat'));
      } catch (err) {
        logger.error(`[${this.name}] Failed to parse CODEX_CONFIG_JSON:`, err);
      }
    }

    this.applyCodexContextConfig(config);

    return config;
  }

  private applyCodexContextConfig(config: NonNullable<CodexOptions['config']>): void {
    const autoCompactTokenLimit = parsePositiveIntegerEnv('CODEX_AUTO_COMPACT_TOKEN_LIMIT');

    if (autoCompactTokenLimit) {
      config.model_auto_compact_token_limit = autoCompactTokenLimit;
    }

  }

  private buildThreadOptions(options: ProviderOptions | undefined): ThreadOptions {
    const workspaceDir = path.resolve(this.context.workspaceDir);
    const model = (options?.model || process.env.AGENT_MODEL || '').trim();
    const effort = resolveEffort(this.name, options?.reasoningEffort);
    const sandboxMode = this.resolveSandboxMode();
    const approvalPolicy = this.resolveApprovalPolicy();

    return {
      ...(model ? { model } : {}),
      ...(effort ? { modelReasoningEffort: effort } : {}),
      sandboxMode,
      approvalPolicy,
      workingDirectory: workspaceDir,
      skipGitRepoCheck: true,
      networkAccessEnabled: process.env.CODEX_NETWORK_DISABLED ? false : true,
      webSearchEnabled: process.env.CODEX_WEB_SEARCH_DISABLED ? false : true,
    };
  }

  private resolveSandboxMode(): SandboxMode {
    const raw = (process.env.CODEX_SANDBOX_MODE || 'workspace-write').trim();
    if (raw === 'read-only' || raw === 'workspace-write') return raw;
    return 'workspace-write';
  }

  private resolveApprovalPolicy(): ApprovalMode {
    const kaedeApproval = process.env.PERMISSION_AUTO_APPROVE?.trim().toLowerCase();
    if (kaedeApproval === '*' || kaedeApproval === 'all') {
      logger.log(`[${this.name}] PERMISSION_AUTO_APPROVE=${kaedeApproval}; forcing CODEX_APPROVAL_POLICY=never.`);
      return 'never';
    }

    const raw = (process.env.CODEX_APPROVAL_POLICY || 'never').trim();
    if (raw === 'on-request' || raw === 'untrusted') {
      logger.log(`[${this.name}] CODEX_APPROVAL_POLICY=${raw} cannot use Discord approval (Codex SDK has no external approval callback); forcing 'never'.`);
      return 'never';
    }
    if (raw === 'never' || raw === 'on-failure') return raw;
    return 'never';
  }

  private async readThreadId(): Promise<string | null> {
    const state = await readSessionFile(sessionFile(THREAD_STATE_DIRNAME, this.context.sessionKey), 'threadId');
    return state?.id ?? null;
  }

  private async ensureThreadStateLoaded(): Promise<void> {
    if (this.threadStateLoaded) return;
    this.threadId = await this.readThreadId();
    this.threadStateLoaded = true;
  }

  private async persistThreadState(): Promise<void> {
    if (!this.threadId) return;
    try {
      await writeSessionFile(sessionFile(THREAD_STATE_DIRNAME, this.context.sessionKey), {
        threadId: this.threadId, updatedAt: new Date().toISOString(),
      });
    } catch {
      // The provider may already have started work. Do not replay the turn.
      logger.error('[codex] Failed to save thread reference');
    }
  }
}

// Re-export so callers can refer to Codex effort type by alias if useful.
export type { ReasoningEffort };
