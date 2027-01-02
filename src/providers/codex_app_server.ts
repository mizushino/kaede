import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import type { CodexOptions, ThreadEvent, ThreadItem, ThreadOptions, Usage } from '@openai/codex-sdk';

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Notice;
  result?: unknown;
  error?: { code: number; message: string; data?: { codexErrorInfo?: { activeTurnNotSteerable?: unknown } } };
}

interface TurnHeader { id: string; status: string; completedAt?: number | null }
interface SampleUsage { inputTokens: number | null; cachedInputTokens: number | null; outputTokens: number | null }
interface OpenedThread { thread: { id: string }; initialTurnsPage?: { data: TurnHeader[] } }

interface Notice {
  threadId: string;
  turnId?: string;
  turn?: { id: string; status: string; error?: { message: string } };
  item?: AppItem;
  tokenUsage?: { last: {
    inputTokens: number; outputTokens: number; cachedInputTokens: number;
    reasoningOutputTokens: number; cacheWriteInputTokens: number;
  } };
}

type AppItem = { id: string } & (
  | { type: 'commandExecution'; command: string; exitCode?: number; aggregatedOutput?: string; status: string }
  | { type: 'fileChange'; changes: { path: string; kind: { type: 'add' | 'delete' | 'update' } }[]; status: string }
  | { type: 'mcpToolCall'; server: string; tool: string; arguments: unknown; status: string }
  | { type: 'agentMessage'; text: string; phase?: string }
  | { type: 'reasoning' | 'plan' }
  | { type: 'webSearch'; query: string }
);

function sdkItem(item: AppItem): ThreadItem | undefined {
  const id = item.id;
  switch (item.type) {
    case 'commandExecution':
      return { id, type: 'command_execution', command: item.command, exit_code: item.exitCode,
        aggregated_output: item.aggregatedOutput ?? '', status: status(item.status) };
    case 'fileChange':
      return { id, type: 'file_change', changes: item.changes.map(c => ({ path: c.path, kind: c.kind.type })),
        status: status(item.status) === 'failed' ? 'failed' : 'completed' };
    case 'mcpToolCall':
      return { id, type: 'mcp_tool_call', server: item.server, tool: item.tool,
        arguments: item.arguments, status: status(item.status) };
    case 'reasoning': return { id, type: 'reasoning', text: '' };
    case 'plan': return { id, type: 'todo_list', items: [] };
    case 'webSearch': return { id, type: 'web_search', query: item.query };
    case 'agentMessage':
      if (item.phase !== 'commentary') return { id, type: 'agent_message', text: item.text };
  }
}

function status(value: string) {
  if (value === 'completed') return 'completed';
  if (value === 'failed' || value === 'declined') return 'failed';
  return 'in_progress';
}

class RpcError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

// Only replay an input when Codex explicitly declined to apply it to this turn.
// In particular, an internal RPC error gives us no receipt of its effects.
function steerMissedTurn(error: NonNullable<RpcMessage['error']>, threadId: string | undefined, turnId: string) {
  if (error.code !== -32600) return false;
  if (error.data?.codexErrorInfo?.activeTurnNotSteerable) return true;
  if (error.message === 'no active turn to steer' || error.message === `thread not found: ${threadId}`) return true;
  const conflict = /^expected active turn id `([^`]+)` but found `([^`]+)`$/.exec(error.message);
  return conflict?.[1] === turnId && conflict[2] !== turnId;
}

export function usesCustomCodexEndpoint(env: NodeJS.ProcessEnv, config?: CodexOptions['config']) {
  return Boolean(env.CODEX_BASE_URL || env.OPENAI_BASE_URL || config?.openai_base_url ||
    (config?.model_provider && config.model_provider !== 'openai'));
}

// One stdio connection per Discord conversation. Only one turn owns its reader.
export class CodexAppServer {
  private readonly child;
  private readonly reader;
  private readonly lines;
  private seq = 0;
  private initialized = false;
  private readonly apiKey?: string;
  private failure?: Error;
  private thread?: string;
  private settings?: string;
  private activeTurn?: string;
  private prefillEnabled = false;
  private lastTurn?: TurnHeader;
  private pendingRead?: Promise<RpcMessage>;
  private loadedInstructions?: string;
  private pendingSteer?: {
    id: number;
    turnId: string;
    result: PromiseWithResolvers<boolean>;
    timer: NodeJS.Timeout;
  };

  constructor(auth: CodexOptions, cwd: string, isolated = false) {
    const args = ['app-server', '--stdio'];
    this.apiKey = auth.apiKey;
    const env = { ...(auth.env ?? process.env) };
    if (this.apiKey) {
      // Keep the bot's saved ChatGPT login intact. Send the explicit key over stdio.
      args.push('-c', 'cli_auth_credentials_store="ephemeral"');
      delete env.CODEX_API_KEY;
      delete env.OPENAI_API_KEY;
    }
    if (isolated) args.push('--disable', 'shell_tool', '-c', 'mcp_servers={}', '-c', 'web_search="disabled"');
    let executable = auth.codexPathOverride;
    if (!executable) {
      const require = createRequire(import.meta.url);
      args.unshift(path.join(path.dirname(require.resolve('@openai/codex/package.json')), 'bin/codex.js'));
      executable = process.execPath;
    }
    this.child = spawn(executable, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
    this.reader = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.lines = this.reader[Symbol.asyncIterator]();
    const failed = (err: Error) => this.close(err);
    this.child.on('error', failed);
    this.child.stdin.on('error', failed);
    this.child.stdout.on('error', failed);
  }

  get closed() {
    return !!this.failure || this.child.exitCode !== null || this.child.signalCode !== null || !this.child.stdin.writable;
  }

  close(error = new Error('Codex app-server closed')) {
    if (this.failure) return;
    this.failure = error;
    if (this.pendingSteer) {
      clearTimeout(this.pendingSteer.timer);
      this.pendingSteer.result.reject(error);
      this.pendingSteer = undefined;
    }
    if (this.activeTurn && this.child.stdin.writable) {
      this.send({ id: ++this.seq, method: 'turn/interrupt', params: { threadId: this.thread, turnId: this.activeTurn } });
    }
    this.child.stdin.end();
    this.reader.close();
    this.child.kill();
    const kill = setTimeout(() => this.child.kill('SIGKILL'), 1500);
    kill.unref();
    this.child.once('close', () => clearTimeout(kill));
  }

  // The turn's existing reader dispatches the reply. Never start another
  // readline iterator while the model and its tools are streaming events.
  steer(text: string): Promise<boolean> {
    if (!this.activeTurn || this.failure) return Promise.resolve(false);
    if (this.pendingSteer) throw new Error('Codex steer already in progress');
    const id = ++this.seq;
    const turnId = this.activeTurn;
    const result = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => this.close(new Error('Codex turn/steer timed out')), 60_000);
    this.pendingSteer = { id, turnId, result, timer };
    this.send({ id, method: 'turn/steer', params: {
      threadId: this.thread, expectedTurnId: turnId, input: [{ type: 'text', text, text_elements: [] }],
    } });
    return result.promise;
  }

  private send(message: object) {
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  private async read(): Promise<RpcMessage> {
    while (true) {
      if (this.failure) throw this.failure;
      const line = await this.lines.next();
      if (line.done) throw this.failure ?? new Error('Codex app-server disconnected');
      const message: RpcMessage = JSON.parse(line.value);
      const pending = this.pendingSteer;
      if (pending && !message.method && message.id === pending.id) {
        clearTimeout(pending.timer);
        this.pendingSteer = undefined;
        if (message.error && steerMissedTurn(message.error, this.thread, pending.turnId)) {
          pending.result.resolve(false);
        } else if (!message.error && (message.result as { turnId?: string } | null)?.turnId === pending.turnId) {
          pending.result.resolve(true);
        } else {
          const error = message.error ? new RpcError(message.error.code, message.error.message)
            : new Error('Unexpected Codex steer acknowledgement');
          pending.result.reject(error);
          this.close(error);
          throw error;
        }
        return message;
      }
      if (message.method && message.id != null) {
        // Kaede has no interactive approval UI for Codex. Fail closed.
        this.send({ id: message.id, error: { code: -32601, message: 'Unsupported client request' } });
      } else {
        return message;
      }
    }
  }

  private async rpc<T>(method: string, params: object, notices?: RpcMessage[], sampleSignal?: AbortSignal): Promise<T> {
    const id = ++this.seq;
    if (this.failure) throw this.failure;
    sampleSignal?.throwIfAborted();
    this.send({ id, method, params });
    const cancelled = sampleSignal && Promise.withResolvers<never>();
    const cancel = () => {
      if (!this.closed) this.send({ id: ++this.seq, method: 'thread/sample/cancel', params: { requestId: id } });
      cancelled?.reject(sampleSignal?.reason);
    };
    sampleSignal?.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(() => this.close(new Error('Codex app-server timed out during ' + method)), 60_000);
    try {
      while (true) {
        // Aborting a sample releases the caller immediately. The next RPC
        // inherits the outstanding read, including any late sample response.
        const next = this.pendingRead ??= this.read();
        const message = cancelled ? await Promise.race([next, cancelled.promise]) : await next;
        sampleSignal?.throwIfAborted();
        this.pendingRead = undefined;
        if (message.id !== id) {
          if (message.method) notices?.push(message);
          continue;
        }
        if (message.error) throw new RpcError(message.error.code, message.error.message);
        return message.result as T;
      }
    } finally {
      sampleSignal?.removeEventListener('abort', cancel);
      clearTimeout(timeout);
    }
  }

  async supportsActiveAccount(enableVoicePrefill = false) {
    if (!this.initialized) {
      this.prefillEnabled = enableVoicePrefill;
      await this.rpc('initialize', {
        clientInfo: { name: 'kaede', version: '1.0' },
        ...(enableVoicePrefill && { capabilities: { experimentalApi: true, requestAttestation: false } }),
      });
      this.send({ method: 'initialized' });
      if (this.apiKey) {
        await this.rpc('account/login/start', { type: 'apiKey', apiKey: this.apiKey });
      }
      this.initialized = true;
    }
    const { account } = await this.rpc<{ account: { type: string } | null }>('account/read', {});
    if (this.apiKey && account?.type !== 'apiKey') {
      throw new Error('Codex authentication failed to select the configured API key');
    }
    return account?.type === 'chatgpt' || account?.type === 'apiKey';
  }

  hasInstructions(text: string) {
    return this.loadedInstructions === text;
  }

  private async resumeThread(params: object, threadId: string, warm: boolean) {
    // A process we just closed may still be releasing its writer lock. Retry
    // only this exact pre-turn error, never start a replacement conversation.
    const backoff = [75, 200, 450, 850];
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.rpc<OpenedThread>('thread/resume', {
          ...params, threadId, excludeTurns: true,
          ...(this.prefillEnabled && warm && {
            initialTurnsPage: { limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' },
          }),
        });
      } catch (error) {
        if (!(error instanceof RpcError && error.code === -32600)) throw error;
        if ([`no rollout found for thread id ${threadId}`, `thread/resume failed: no rollout found for thread id ${threadId}`].includes(error.message)) return;
        if (this.closed || attempt >= backoff.length || error.message !== `thread ${threadId} already has an active writer`) throw error;
        await delay(backoff[attempt]);
      }
    }
  }

  async prepareThread(saved: string | null, options: ThreadOptions,
    config: CodexOptions['config'], mode: 'resume-only' | 'conversation' | 'ephemeral') {
    const params = {
      cwd: options.workingDirectory, model: options.model, sandbox: options.sandboxMode,
      approvalPolicy: options.approvalPolicy,
      config: { ...config, 'sandbox_workspace_write.network_access': options.networkAccessEnabled,
        web_search: options.webSearchMode ?? (options.webSearchEnabled ? 'live' : 'disabled'),
        ...(options.modelReasoningEffort ? { model_reasoning_effort: options.modelReasoningEffort } : {}) },
    };
    const settings = JSON.stringify(params);
    if (!this.thread || saved !== this.thread || settings !== this.settings) {
      let opened = saved ? await this.resumeThread(params, saved, mode === 'resume-only') : undefined;
      if (!opened && mode === 'resume-only') return;
      opened ??= await this.rpc<OpenedThread>('thread/start', { ...params, ephemeral: mode === 'ephemeral' });
      this.thread = opened.thread.id;
      this.loadedInstructions = typeof config?.developer_instructions === 'string' ? config.developer_instructions : undefined;
      this.lastTurn = this.thread === saved ? opened.initialTurnsPage?.data?.[0] : undefined;
      this.settings = settings;
      return this.thread;
    }
  }

  // thread/sample inherits the loaded prompt and tool schemas. It neither
  // appends a turn nor executes a predicted tool call. Never fall back to turn/start.
  prefillVoice(options: ThreadOptions, idleBefore: number, signal: AbortSignal) {
    const last = this.lastTurn;
    if (!this.prefillEnabled || !this.thread || this.activeTurn || last?.status !== 'completed' ||
        !last.id || !last.completedAt || !Number.isFinite(last.completedAt) || last.completedAt * 1000 > idleBefore) return;
    return this.rpc<SampleUsage>('thread/sample', {
      threadId: this.thread, expectedTurnId: last.id, model: options.model, effort: options.modelReasoningEffort,
      prompt: 'Cache warmup only. Do not use tools. Reply with a single period.',
      interruptOnCancel: true,
    }, undefined, signal);
  }

  async *events(prompt: string, saved: string | null, options: ThreadOptions,
    config: CodexOptions['config'], ephemeral = false, refreshInstructions?: string): AsyncGenerator<ThreadEvent> {
    const opened = await this.prepareThread(saved, options, config, ephemeral ? 'ephemeral' : 'conversation');
    if (!this.thread) throw new Error('Codex app-server did not open a thread');
    // A resumed history keeps its original developer message, even when
    // thread/resume supplies new settings. Do this only before a real turn.
    const refresh = refreshInstructions && this.thread === saved;
    if (refresh) {
      await this.rpc('thread/inject_items', {
        threadId: this.thread,
        items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: refreshInstructions }] }],
      });
    }
    if (opened || refresh) yield { type: 'thread.started', thread_id: this.thread };

    // Servers can publish notifications before acknowledging turn/start.
    const early: RpcMessage[] = [];
    const { turn } = await this.rpc<{ turn: { id: string } }>('turn/start', {
      threadId: this.thread, model: options.model, effort: options.modelReasoningEffort,
      input: [{ type: 'text', text: prompt, text_elements: [] }],
    }, early);
    this.activeTurn = turn.id;
    this.lastTurn = undefined;
    yield { type: 'turn.started' };
    let usage: Usage = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 0 };
    while (true) {
      const { method, params: p } = early.shift() ?? await this.read();
      if (p?.threadId !== this.thread || (p.turnId ?? p.turn?.id) !== turn.id) continue;
      if (method === 'thread/tokenUsage/updated' && p.tokenUsage) {
        const u = p.tokenUsage.last;
        usage = { input_tokens: u.inputTokens, output_tokens: u.outputTokens, cached_input_tokens: u.cachedInputTokens,
          cache_write_input_tokens: u.cacheWriteInputTokens, reasoning_output_tokens: u.reasoningOutputTokens };
      }
      if ((method === 'item/started' || method === 'item/completed') && p.item) {
        const item = sdkItem(p.item);
        if (item) yield { type: method === 'item/started' ? 'item.started' : 'item.completed', item };
      }
      if (method === 'turn/completed' && p.turn) {
        this.activeTurn = undefined;
        // Completion can overtake the acknowledgement. Settle queue ownership
        // before allowing the agent loop to start its next turn.
        while (this.pendingSteer) await this.read();
        if (p.turn.status !== 'completed') throw new Error(p.turn.error?.message ?? 'Codex turn ' + p.turn.status);
        this.lastTurn = { id: turn.id, status: 'completed', completedAt: Date.now() / 1000 };
        yield { type: 'turn.completed', usage };
        return;
      }
    }
  }
}
