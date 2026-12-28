import { CopilotSession } from '@github/copilot-sdk';
import type { ElicitationContext, ElicitationResult, MessageOptions, ResumeSessionConfig, SessionEvent, Tool } from '@github/copilot-sdk';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import type { CopilotClientManager } from '../core/client.js';
import { FunctionLoader } from '../core/functions.js';
import { createTools, type ToolContext } from '../core/tools.js';
import { createPermissionHandler, type PermissionConfig } from '../core/permissions.js';
import { logger } from '../core/logger.js';
import { areFunctionManagementToolsEnabled, areScheduleManagementToolsEnabled } from '../core/tool_features.js';
import { asJsonObject, BaseProvider } from './provider.js';
import type { ContextUsageInfo, ProviderContext, ProviderOptions, ReasoningEffort as BaseReasoningEffort } from './provider.js';

export type ReasoningEffort = BaseReasoningEffort;
export type CopilotSendErrorAction = 'retry' | 'stop' | 'connection' | 'fail';

const USER_RESPONSE_TIMEOUT = Number(process.env.USER_RESPONSE_TIMEOUT_MS) || 300_000;
export const DEFAULT_REASONING_EFFORT = (process.env.AGENT_REASONING_EFFORT || '') as ReasoningEffort | '';

export interface CopilotProviderContext extends ProviderContext {
	clientManager: CopilotClientManager;
	functionLoader: FunctionLoader;
	permissionConfig: PermissionConfig;
	botUserId: string;
	getModel(): string;
	getReasoningEffort(): ReasoningEffort | '';
	/**
	 * Factory invoked once per session-config build. Returns a fresh ToolContext
	 * snapshot of the owning agent's mutable state (model, queue, counter, etc.).
	 * Implementations should construct a new object each call rather than caching.
	 */
	createToolContext(): ToolContext;
}

export class CopilotCodeProvider extends BaseProvider {
	readonly name = 'copilot';

	private currentSession: CopilotSession | null = null;
	private readonly sendMessageToolCalls = new Set<string>();
	private lastSendMessageCompletedAt = 0;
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
		if (this.currentSession) {
			try { await this.currentSession.disconnect(); } catch {}
			this.currentSession = null;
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
		const { config, fnTools } = await this.buildSessionConfig();
		const session = await this.ensureSession(config, fnTools.length);

		const imageAttachments = (options?.attachments ?? []).map(filePath => ({ type: 'file' as const, path: filePath }));

		await this.sendAndWaitForDiscordReply(session, {
			prompt,
			...(imageAttachments.length > 0 ? { attachments: imageAttachments } : {}),
		});
	}

	private async sendAndWaitForDiscordReply(session: CopilotSession, options: MessageOptions, timeoutMs = 60_000): Promise<void> {
		let timeoutId: ReturnType<typeof setTimeout> | undefined;
		let unsubscribe: (() => void) | undefined;

		const waitForCompletion = new Promise<void>((resolve, reject) => {
			const finish = (fn: () => void) => {
				if (timeoutId) clearTimeout(timeoutId);
				unsubscribe?.();
				fn();
			};

			timeoutId = setTimeout(() => {
				finish(() => reject(new Error(`Timeout after ${timeoutMs}ms waiting for session.idle`)));
			}, timeoutMs);

			unsubscribe = session.on((event: SessionEvent) => {
				if (event.type === 'tool.execution_start') {
					const data = event.data;
					if (data.toolName === 'send_message') {
						this.sendMessageToolCalls.add(data.toolCallId);
					}
					return;
				}

				if (event.type === 'tool.execution_complete') {
					const data = event.data;
					if (!data.success) this.context.messenger.onToolFailure?.();
					if (this.sendMessageToolCalls.delete(data.toolCallId)) {
						this.lastSendMessageCompletedAt = Date.now();
						finish(resolve);
					}
					return;
				}

				if (event.type === 'session.idle') {
					finish(resolve);
					return;
				}

				if (event.type === 'session.error') {
					if (this.isPostSendMessageQueryError(event.data?.message)) {
						finish(resolve);
						return;
					}
					const error = new Error(event.data.message);
					error.stack = event.data.stack;
					finish(() => reject(error));
				}
			});
		});

		try {
			await session.send(options);
			await waitForCompletion;
		} catch (error) {
			if (this.isPostSendMessageQueryError((error as Error).message)) return;
			throw error;
		} finally {
			if (timeoutId) clearTimeout(timeoutId);
			unsubscribe?.();
		}
	}

	async handleSendError(error: Error): Promise<CopilotSendErrorAction> {
		const message = error.message || '';

		if (message.includes('Timeout') && message.includes('session.idle')) {
			logger.log(`[${this.context.getModel()}] Session expired after timeout, ending normally`);
			return 'stop';
		}

		if (message.includes('No tool output found for function call')) {
			logger.log(`[${this.context.getModel()}] Discarding corrupted session after interrupted tool call`);
			await this.discardSession();
			return 'retry';
		}

		if (message.includes("Cannot read properties of null") || message.includes("Cannot read properties of undefined")) {
			logger.log(`[${this.context.getModel()}] Null/undefined property error in session, discarding session and retrying`);
			await this.discardSession();
			return 'retry';
		}

		if (message.includes('Connection is closed') || message.includes('ConnectionError') || message.includes('Session not found')) {
			this.context.clientManager.invalidate();
			this.currentSession = null;
			return 'connection';
		}

		return 'fail';
	}

	private isPostSendMessageQueryError(message?: string): boolean {
		if (!message) return false;
		if (Date.now() - this.lastSendMessageCompletedAt > 10_000) return false;
		return message.includes("Cannot read properties of null") || message.includes("Cannot read properties of undefined");
	}

	dispose(): void {
		this.disconnectCurrentSession();
		super.dispose();
	}

	async deleteSession(): Promise<void> {
		const client = await this.context.clientManager.getClient();
		const sessionId = this.getSessionId();
		try { await client.deleteSession(sessionId); } catch {}
	}

	private getSessionId(): string {
		return `session_${this.context.sessionKey}`;
	}

	private disconnectCurrentSession(): void {
		if (!this.currentSession) return;
		void this.currentSession.disconnect().catch(() => {});
		this.currentSession = null;
	}

	private async discardSession(): Promise<void> {
		const sessionId = this.getSessionId();
		this.disconnectCurrentSession();

		const client = await this.context.clientManager.getClient();
		try { await client.deleteSession(sessionId); } catch {}
	}

	private buildProviderConfig() {
		const baseUrl = process.env.COPILOT_PROVIDER_BASE_URL;
		if (!baseUrl) return undefined;
		const type = (process.env.COPILOT_PROVIDER_TYPE as 'openai' | 'azure' | 'anthropic') || 'openai';
		return {
			type,
			baseUrl,
			...(process.env.COPILOT_PROVIDER_API_KEY ? { apiKey: process.env.COPILOT_PROVIDER_API_KEY } : {}),
		};
	}

	private async buildSessionConfig() {
		const channelId = this.context.messenger.channelId;
		const provider = this.buildProviderConfig();
		const reasoningEffort = this.context.getReasoningEffort();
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
			...(provider ? { provider } : {}),
			...(reasoningEffort ? { reasoningEffort } : {}),
			...(modelCapabilities ? { modelCapabilities } : {}),
			...(infiniteSessions ? { infiniteSessions } : {}),
			onPermissionRequest: createPermissionHandler(this.context.messenger, this.context.permissionConfig, this.context.workspaceDir),
			onElicitationRequest: async (context: ElicitationContext): Promise<ElicitationResult> => {
				const { message, requestedSchema } = context;
				const outcome = await this.runElicitation(message, requestedSchema ?? {}, USER_RESPONSE_TIMEOUT);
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
			systemMessage: {
				content: `You are a helpful AI assistant operating in a chat channel.
Your working directory is ${path.resolve(this.context.workspaceDir)}.
Use the send_message tool to respond to users. Always respond in the same language as the user's message.
You may reply to a specific message by including the messageId parameter.
The current channel ID is: ${channelId}
${this.context.botUserId ? `Your Discord user ID is: ${this.context.botUserId}` : ''}
${areFunctionManagementToolsEnabled()
	? `\nYou have a self-modifiable function system (functions dir: ${this.context.functionLoader.functionsDir}).\nTools: list_funcs, read_func, write_func, delete_func, run_func`
	: ''}
${areScheduleManagementToolsEnabled()
	? `\n\nYou can manage scheduled tasks (cron-based, timezone: Asia/Tokyo).\nTools: add_schedule, list_schedules, remove_schedule\nWhen users ask to schedule something, convert their request to a cron expression and use add_schedule.`
	: ''}

IMPORTANT RULES:
- ALWAYS use the send_message tool to send responses. Never output text directly without calling send_message.
- When you need clarification or want the user to choose from options, use the built-in user input flow instead of only describing a question in plain text.${this.buildAgentsMdAppend()}`,
			},
		};

		return { config, fnTools };
	}

	private async ensureSession(config: ResumeSessionConfig, fnToolCount: number): Promise<CopilotSession> {
		if (this.currentSession) return this.currentSession;
		const client = await this.context.clientManager.getClient();
		const sessionId = this.getSessionId();

		try {
			const session = await client.resumeSession(sessionId, config);
			this.setupEventHandlers(session);
			this.currentSession = session;
			logger.log(`[${this.context.getModel()}] Resumed session ${sessionId} (${fnToolCount} function tool(s) loaded)`);
			return session;
		} catch (error) {
			logger.log(`[${this.context.getModel()}] Could not resume session ${sessionId}: ${(error as Error).message?.slice(0, 100) || 'unknown'}`);
		}

		try { await client.deleteSession(sessionId); } catch {}
		const session = await client.createSession({ sessionId, ...config });
		this.setupEventHandlers(session);
		this.currentSession = session;
		logger.log(`[${this.context.getModel()}] Created session ${sessionId} (${fnToolCount} function tool(s) loaded)`);
		return session;
	}

	private setupEventHandlers(session: CopilotSession): void {
		session.on('tool.execution_start', (event) => {
			const toolName = event?.data?.toolName || '';
			const args = asJsonObject(event?.data?.arguments) ?? {};
			const detail = this.formatToolDetail(toolName, args);
			logger.log(`[${this.context.getModel()}] tool: ${toolName}${detail ? ` | ${detail}` : ''}`);
			if (toolName !== 'send_message') {
				this.context.messenger.setStatus(this.formatToolStatus(toolName, detail || undefined));
			}
		});

		session.on('session.idle', () => {
			this.context.messenger.clearStatus();
			this.context.messenger.stopTyping();
		});

		session.on('session.usage_info', (event) => {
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

	private buildAgentsMdAppend(): string {
		const agentsMdPath = process.env.AGENTS_MD_PATH?.trim();
		if (!agentsMdPath) return '';

		const resolvedPath = path.resolve(agentsMdPath);
		if (!existsSync(resolvedPath)) {
			logger.error(`[COPILOT] AGENTS_MD_PATH not found: ${resolvedPath}`);
			return '';
		}

		try {
			const content = readFileSync(resolvedPath, 'utf8');
			logger.log(`[COPILOT] Using custom AGENTS.md from: ${resolvedPath}`);
			return `\n\n${content}`;
		} catch (err) {
			logger.error(`[COPILOT] Failed to read AGENTS_MD_PATH: ${err}`);
			return '';
		}
	}
}

function readPositiveIntegerEnv(primary: string, legacy?: string): number | undefined {
	const raw = process.env[primary] ?? (legacy ? process.env[legacy] : undefined);
	if (!raw) return undefined;

	const value = Number(raw);
	if (!Number.isInteger(value) || value <= 0) {
		logger.log(`[Agent] Ignoring ${primary} because it must be a positive integer: ${raw}`);
		return undefined;
	}

	return value;
}

function readThresholdEnv(primary: string, legacy?: string): number | undefined {
	const raw = process.env[primary] ?? (legacy ? process.env[legacy] : undefined);
	if (!raw) return undefined;

	const value = Number(raw);
	if (!Number.isFinite(value) || value < 0 || value > 1) {
		logger.log(`[Agent] Ignoring ${primary} because it must be a number between 0 and 1 inclusive: ${raw}`);
		return undefined;
	}

	return value;
}
