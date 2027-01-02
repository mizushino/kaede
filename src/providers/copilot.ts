import { CopilotSession } from '@github/copilot-sdk';
import type { ElicitationContext, ElicitationResult, MessageOptions, ProviderConfig, SessionEvent, SessionHooks } from '@github/copilot-sdk';
import path from 'path';
import type { CopilotClientManager } from '../core/client.js';
import { copilotTurnTimeout, userResponseTimeout } from '../core/config.js';
import { FunctionLoader } from '../core/functions.js';
import { createTools, type ToolContext } from '../core/tools.js';
import { createPermissionHandler, type PermissionConfig } from '../core/permissions.js';
import { logger } from '../core/logger.js';
import { discordInstructions, sessionSlashInstructions, voiceSessionInstructions, workspaceInstructions } from '../core/prompt_helpers.js';
import { hasDiscordOutcome, type ActiveRequest } from '../core/queue_state.js';
import { resolveEffort } from '../core/reasoning.js';
import { prefillVoice } from './copilot_warmup.js';
import { CopilotVoiceSteering } from './copilot_voice.js';
import type { QueuedMessage } from '../core/messages.js';
import { asJsonObject, BaseProvider } from './provider.js';
import type { ContextUsageInfo, ProviderContext, ProviderOptions, ReasoningEffort as BaseReasoningEffort } from './provider.js';

export type ReasoningEffort = BaseReasoningEffort;
export type CopilotSendErrorAction = 'retry' | 'connection' | 'fail';

class CopilotConnectionError extends Error {
	constructor(cause: Error, readonly generation: number) {
		super(cause.message, { cause });
	}
}

function isMainEvent(event: SessionEvent) {
	return !event.agentId && !event.checkpoint;
}

export interface CopilotProviderContext extends ProviderContext {
	clientManager: CopilotClientManager;
	functionLoader: FunctionLoader;
	permissionConfig: PermissionConfig;
	botUserId: string;
	getModel(): string;
	getReasoningEffort(): ReasoningEffort | '';
	buildVoicePrompt?(item: QueuedMessage): string;
	/**
	 * Factory invoked once per session-config build. Returns a fresh ToolContext
	 * snapshot of the owning agent's mutable state (model, queue, counter, etc.).
	 * Implementations should construct a new object each call rather than caching.
	 */
	createToolContext(): ToolContext;
}

export function copilotProviderConfig(env = process.env): ProviderConfig | undefined {
	const baseUrl = env.COPILOT_PROVIDER_BASE_URL;
	if (!baseUrl) return undefined;
	const type = (env.COPILOT_PROVIDER_TYPE as 'openai' | 'azure' | 'anthropic') || 'openai';
	const wireApi = env.COPILOT_PROVIDER_WIRE_API;
	return {
		type,
		baseUrl,
		...(type !== 'anthropic' && (wireApi === 'responses' || wireApi === 'completions') ? { wireApi } : {}),
		...(env.COPILOT_PROVIDER_API_KEY ? { apiKey: env.COPILOT_PROVIDER_API_KEY } : {}),
	};
}

export class CopilotCodeProvider extends BaseProvider {
	readonly name = 'copilot';
	readonly sessionVoice = process.env.VOICE_ENABLED === '1';

	private currentSession: { session: CopilotSession; instructions: string; generation: number } | null = null;
	private warming?: { cancel: AbortController; done: Promise<void> };
	private disposed = false;
	private disconnecting?: Promise<void>;
	private cancelTurn?: () => void;
	private lastUsageInfo: {
		currentTokens: number;
		tokenLimit: number;
		conversationTokens?: number;
		systemTokens?: number;
		toolDefinitionsTokens?: number;
		messagesLength: number;
	} | null = null;

	constructor(protected readonly context: CopilotProviderContext) {
		super(context);
	}

	protected getDisplayName(): string {
		return 'Copilot SDK';
	}

	async setModel(): Promise<void> {
		this.warming?.cancel.abort();
		await this.disconnectCurrentSession();
	}

	async warmVoice(signal: AbortSignal, model: string, effort: ReasoningEffort | '') {
		if (this.disposed || signal.aborted || !this.sessionVoice || this.context.messenger.activeRequest ||
			!process.env.COPILOT_PROVIDER_BASE_URL || this.warming) return;

		const cancel = new AbortController();
		const deadline = AbortSignal.any([signal, cancel.signal, AbortSignal.timeout(30_000)]);
		const start = performance.now();
		const done = (async () => {
			const { config } = await this.buildSessionConfig();
			deadline.throwIfAborted();
			const client = await this.context.clientManager.getClient();
			await prefillVoice(client, this.getSessionId(), {
				...config, model, reasoningEffort: resolveEffort(this.name, effort),
			}, deadline);
			if (!deadline.aborted) logger.log(`[Voice] AI 履歴の先読み完了 (${Math.round(performance.now() - start)} ms)。`);
		})();
		this.warming = { cancel, done };
		try {
			await done;
		} catch (error) {
			if (!signal.aborted && !cancel.signal.aborted) throw error;
		} finally {
			this.warming = undefined;
		}
	}

	override async getContextUsage(): Promise<ContextUsageInfo | null> {
		const usage = this.lastUsageInfo;
		if (!usage || !usage.tokenLimit) return null;
		const categories: { name: string; tokens: number }[] = [];
		if (usage.systemTokens != null) categories.push({ name: 'System', tokens: usage.systemTokens });
		if (usage.toolDefinitionsTokens != null) categories.push({ name: 'Tools', tokens: usage.toolDefinitionsTokens });
		if (usage.conversationTokens != null) categories.push({ name: 'Conversation', tokens: usage.conversationTokens });
		return {
			totalTokens: usage.currentTokens,
			maxTokens: usage.tokenLimit,
			percentage: usage.tokenLimit > 0 ? (usage.currentTokens / usage.tokenLimit) * 100 : 0,
			model: this.context.getModel(),
			categories,
		};
	}

	async sendPrompt(prompt: string, options?: ProviderOptions): Promise<void> {
		// A real message always takes priority over speculative work.
		this.warming?.cancel.abort();
		const generation = this.context.clientManager.generation;
		try {
			const session = await this.ensureSession(generation);
			this.checkConnection(generation);
			const imageAttachments = (options?.attachments ?? []).map(filePath => ({ type: 'file' as const, path: filePath }));
			await this.sendAndWaitForDiscordReply(session, {
				prompt,
				...(imageAttachments.length > 0 ? { attachments: imageAttachments } : {}),
			});
		} catch (error) {
			if (error instanceof Error && /Connection is closed|ConnectionError|Session not found/.test(error.message)) {
				throw new CopilotConnectionError(error, generation);
			}
			throw error;
		}
	}

	private async sendAndWaitForDiscordReply(session: CopilotSession, options: MessageOptions, timeoutMs = copilotTurnTimeout()): Promise<void> {
		const { messenger } = this.context;
		const request = messenger.activeRequest;
		const signal = request?.signal;
		signal?.throwIfAborted();

		const { promise, resolve, reject } = Promise.withResolvers<void>();
		let remaining = timeoutMs;
		let started = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let waiting = 0;
		let ended = false;
		const steering = request?.kind === 'voice' && request.voice && this.context.buildVoicePrompt
			? new CopilotVoiceSteering(request, session, this.context.buildVoicePrompt,
				() => !waiting && messenger.activeRequest === request && this.currentSession?.session === session &&
					this.currentSession.generation === this.context.clientManager.generation &&
					this.currentSession.instructions === this.systemInstructions(),
				resolve)
			: undefined;
		const interrupt = (reason: string) => {
			if (!this.cancelTurn) return;
			this.cancelTurn = undefined;
			reject(new Error(reason));
			void session.abort().catch(() => {});
			this.disconnectCurrentSession();
		};
		const cancel = () => interrupt('Discord request cancelled');
		const startTimer = () => {
			started = Date.now();
			timer = setTimeout(() => interrupt('Timeout waiting for Copilot session.idle'), remaining);
		};
		const unsubscribe = session.on((event: SessionEvent) => {
			// A live child tool can have side effects. Replayed events cannot.
			if (!event.checkpoint) {
				if (event.type === 'tool.execution_start' && request) request.toolStarted = true;
				if (event.type === 'tool.execution_complete' && !event.data.success) messenger.onToolFailure?.();
			}
			if (!isMainEvent(event)) return;
			// send_message may fail, defer, or be one of several tool calls.
			// Only the Discord adapter knows which messages were delivered.
			if (steering) steering.event(event);
			else if (event.type === 'session.idle') resolve();
			if (event.type === 'session.error') {
				steering?.close();
				reject(new Error(event.data.message));
			}
		});

		// A question has its own Discord timeout. Overlapping questions must
		// neither consume inference time nor reset the timer.
		messenger.pauseForInput = () => {
			if (ended) return () => {};
			if (++waiting === 1) {
				clearTimeout(timer);
				remaining = Math.max(0, remaining - (Date.now() - started));
			}
			return () => {
				if (!ended && --waiting === 0) startTimer();
			};
		};
		this.cancelTurn = cancel;
		signal?.addEventListener('abort', cancel, { once: true });
		startTimer();
		try {
			// The send RPC itself can stall. Its response is not a delivery receipt.
			void session.send(options).then(() => steering?.start(), reject);
			await promise;
		} finally {
			ended = true;
			steering?.close();
			clearTimeout(timer);
			unsubscribe();
			this.cancelTurn = undefined;
			messenger.pauseForInput = undefined;
			signal?.removeEventListener('abort', cancel);
		}
	}

	async handleSendError(error: Error): Promise<CopilotSendErrorAction> {
		const message = error.message || '';

		if (message.includes('No tool output found for function call') ||
			message.includes('Cannot read properties of null') || message.includes('Cannot read properties of undefined')) {
			// A failed turn is not proof that the saved conversation is invalid.
			await this.disconnectCurrentSession();
			return 'retry';
		}

		if (error instanceof CopilotConnectionError) {
			this.context.clientManager.invalidate(error.generation);
			if (this.currentSession?.generation === error.generation) this.currentSession = null;
			return 'connection';
		}

		return 'fail';
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.warming?.cancel.abort();
		this.cancelTurn?.();
		await this.warming?.done.catch(() => {});
		await this.disconnectCurrentSession();
		super.dispose();
	}

	async deleteSession(): Promise<void> {
		await this.disconnectCurrentSession();
		const client = await this.context.clientManager.getClient();
		const sessionId = this.getSessionId();
		if (await client.getSessionMetadata(sessionId) !== undefined) await client.deleteSession(sessionId);
	}

	private getSessionId(): string {
		return `session_${this.context.sessionKey}`;
	}

	private disconnectCurrentSession() {
		if (this.currentSession) {
			if (this.currentSession.generation === this.context.clientManager.generation) {
				this.disconnecting = this.currentSession.session.disconnect().catch(() => {});
			}
			this.currentSession = null;
		}
		return this.disconnecting;
	}

	// A session can alternate between chat and voice. Check the active turn
	// at stop time, and never publish the SDK's raw assistant output.
	private deliveryHooks(): SessionHooks {
		const { messenger } = this.context;
		const reminders = new WeakMap<ActiveRequest, 'pending' | 'attempted'>();
		const undelivered = (request: ActiveRequest) => !request.signal?.aborted && !request.delivery &&
			!request.sendFailed && !request.partialSend && !hasDiscordOutcome(request);
		return {
			onAgentStop: ({ stopReason, stopHookActive }) => {
				const request = messenger.activeRequest;
				if (stopReason !== 'end_turn' || stopHookActive || !request || reminders.has(request)) return;
				if (request.kind || request.voice || !request.requesterId) return;
				if (request.toolStarted || request.toolFailed || request.questionAsked || !undelivered(request)) return;
				reminders.set(request, 'pending');
				logger.log('[Copilot] Chat turn ended without a tool call. Requesting delivery once.');
				return {
					decision: 'block',
					reason: 'Your text was not delivered to Discord. Call send_message once with the original channelId and messageId and your intended reply as content. Do not repeat any other actions.',
				};
			},
			onPreToolUse: ({ toolName }) => {
				const request = messenger.activeRequest;
				if (!request || !reminders.has(request)) return;
				if (toolName !== 'send_message' || reminders.get(request) !== 'pending' || !undelivered(request)) {
					return { permissionDecision: 'deny', permissionDecisionReason: 'Only one pending Discord reply may be sent.' };
				}
				reminders.set(request, 'attempted');
			},
		};
	}

	private systemInstructions(): string {
		return [
			discordInstructions('copilot'),
			this.context.botUserId && 'Your Discord ID: ' + this.context.botUserId,
			sessionSlashInstructions,
			this.sessionVoice && workspaceInstructions(this.context.workspaceDir),
			this.sessionVoice && voiceSessionInstructions(),
		].filter(Boolean).join('\n');
	}

	private async buildSessionConfig(instructions = this.systemInstructions()) {
		const provider = copilotProviderConfig();
		const reasoningEffort = resolveEffort(this.name, this.context.getReasoningEffort());
		const maxContextWindowTokens = readPositiveIntegerEnv('COPILOT_MAX_CONTEXT_WINDOW_TOKENS');
		const maxPromptTokens = readPositiveIntegerEnv('COPILOT_MAX_PROMPT_TOKENS');
		const bgCompactionThreshold = readThresholdEnv('COPILOT_BACKGROUND_COMPACTION_THRESHOLD');
		const bufferExhaustionThreshold = readThresholdEnv('COPILOT_BUFFER_EXHAUSTION_THRESHOLD');

		if (maxContextWindowTokens !== undefined && maxPromptTokens !== undefined && maxPromptTokens > maxContextWindowTokens) {
			throw new Error(
				`COPILOT_MAX_PROMPT_TOKENS (${maxPromptTokens}) must not exceed ` +
					`COPILOT_MAX_CONTEXT_WINDOW_TOKENS (${maxContextWindowTokens})`,
			);
		}

		const modelLimits =
			maxContextWindowTokens !== undefined || maxPromptTokens !== undefined
				? {
						...(maxContextWindowTokens !== undefined
							? { max_context_window_tokens: maxContextWindowTokens }
							: {}),
						...(maxPromptTokens !== undefined ? { max_prompt_tokens: maxPromptTokens } : {}),
					}
				: undefined;
		const modelCapabilities = modelLimits ? { limits: modelLimits } : undefined;

		const infiniteSessions =
			bgCompactionThreshold !== undefined || bufferExhaustionThreshold !== undefined
				? {
						...(bgCompactionThreshold !== undefined ? { backgroundCompactionThreshold: bgCompactionThreshold } : {}),
						...(bufferExhaustionThreshold !== undefined ? { bufferExhaustionThreshold } : {}),
					}
				: undefined;

		const toolContext = this.context.createToolContext();
		const fnTools = await this.context.functionLoader.loadTools(toolContext);
		const tools = [
			...createTools(toolContext),
			...this.context.functionLoader.createTools(toolContext),
			...fnTools,
		];

		const config = {
			model: this.context.getModel(),
			workingDirectory: path.resolve(this.context.workspaceDir),
			enableConfigDiscovery: true,
			// Kaede loads workspace instructions on each turn. Keep skill discovery.
			skipCustomInstructions: true,
			...(provider ? { provider } : {}),
			...(reasoningEffort ? { reasoningEffort } : {}),
			...(modelCapabilities ? { modelCapabilities } : {}),
			...(infiniteSessions ? { infiniteSessions } : {}),
			onPermissionRequest: createPermissionHandler(this.context.messenger, this.context.permissionConfig, this.context.workspaceDir),
			onElicitationRequest: async (context: ElicitationContext): Promise<ElicitationResult> => {
				const { message, requestedSchema } = context;
				const outcome = await this.runElicitation(message, requestedSchema ?? {}, userResponseTimeout());
				if (outcome.action === 'accept') {
					return { action: 'accept', content: outcome.content };
				}
				return { action: outcome.action };
			},
			onUserInputRequest: async (request: { question: string; choices?: string[]; allowFreeform?: boolean }) => {
				const { answer, wasFreeform } = await this.context.messenger.requestUserInput(
					request.question,
					request.choices,
					request.allowFreeform,
				);
				return { answer, wasFreeform };
			},
			tools,
			hooks: this.deliveryHooks(),
			systemMessage: { content: instructions },
		};

		return { config, fnTools };
	}

	private checkConnection(generation: number) {
		if (generation !== this.context.clientManager.generation) throw new Error('Connection is closed');
	}

	private async ensureSession(generation = this.context.clientManager.generation): Promise<CopilotSession> {
		const signal = this.context.messenger.activeRequest?.signal;
		signal?.throwIfAborted();
		// Compare the effective instructions, not file timestamps. A changed
		// preference takes effect at the next turn boundary, keeping the same ID.
		const instructions = this.systemInstructions();
		// The old client was already stopped by a peer. Never detach through
		// its dead transport or send to a session it owned.
		if (this.currentSession?.generation !== generation) this.currentSession = null;
		if (this.currentSession?.instructions === instructions) return this.currentSession.session;
		// Cancellation clears currentSession immediately. The old detach still
		// owns this session ID until its promise settles.
		await this.disconnectCurrentSession();
		signal?.throwIfAborted();
		// The SDK binds tools on create/resume. Inspecting them spawns isolated workers.
		const { config, fnTools } = await this.buildSessionConfig(instructions);
		signal?.throwIfAborted();
		this.checkConnection(generation);
		const client = await this.context.clientManager.getClient();
		signal?.throwIfAborted();
		this.checkConnection(generation);
		const sessionId = this.getSessionId();

		const existing = await client.getSessionMetadata(sessionId);
		signal?.throwIfAborted();
		this.checkConnection(generation);
		const session = existing === undefined
			? await client.createSession({ sessionId, ...config })
			: await client.resumeSession(sessionId, config);
		this.checkConnection(generation);
		this.setupEventHandlers(session);
		this.currentSession = { session, instructions, generation };
		logger.log(`[${this.context.getModel()}] ${existing ? 'Resumed' : 'Created'} session ${sessionId} (${fnTools.length} function tool(s) loaded)`);
		return session;
	}

	private setupEventHandlers(session: CopilotSession): void {
		const active = () => this.currentSession?.session === session &&
			this.currentSession.generation === this.context.clientManager.generation;
		session.on('tool.execution_start', (event) => {
			if (!active() || !isMainEvent(event)) return;
			const toolName = event?.data?.toolName || '';
			const args = asJsonObject(event?.data?.arguments) ?? {};
			const detail = this.context.messenger.activeRequest?.voice ? '' : this.formatToolDetail(toolName, args);
			logger.log(`[${this.context.getModel()}] tool: ${toolName}${detail ? ` | ${detail}` : ''}`);
			if (toolName !== 'send_message') {
				this.context.messenger.setStatus(this.formatToolStatus(toolName, detail || undefined));
			}
		});

		session.on('session.idle', (event) => {
			if (!active() || !isMainEvent(event)) return;
			this.context.messenger.clearStatus();
			this.context.messenger.stopTyping();
		});

		session.on('session.usage_info', (event) => {
			if (!active() || !isMainEvent(event)) return;
			const data = event?.data;
			if (!data || typeof data.currentTokens !== 'number' || typeof data.tokenLimit !== 'number') return;
			this.lastUsageInfo = {
				currentTokens: data.currentTokens,
				tokenLimit: data.tokenLimit,
				conversationTokens: typeof data.conversationTokens === 'number' ? data.conversationTokens : undefined,
				systemTokens: typeof data.systemTokens === 'number' ? data.systemTokens : undefined,
				toolDefinitionsTokens: typeof data.toolDefinitionsTokens === 'number' ? data.toolDefinitionsTokens : undefined,
				messagesLength: typeof data.messagesLength === 'number' ? data.messagesLength : 0,
			};
		});
	}

}

function readPositiveIntegerEnv(primary: string): number | undefined {
	const raw = process.env[primary];
	if (!raw) return undefined;

	const value = Number(raw);
	if (!Number.isInteger(value) || value <= 0) {
		logger.log(`[Agent] Ignoring ${primary} because it must be a positive integer: ${raw}`);
		return undefined;
	}

	return value;
}

function readThresholdEnv(primary: string): number | undefined {
	const raw = process.env[primary];
	if (!raw) return undefined;

	const value = Number(raw);
	if (!Number.isFinite(value) || value < 0 || value > 1) {
		logger.log(`[Agent] Ignoring ${primary} because it must be a number between 0 and 1 inclusive: ${raw}`);
		return undefined;
	}

	return value;
}
