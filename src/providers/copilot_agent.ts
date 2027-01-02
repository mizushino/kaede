import { functionsPath } from '../core/workspace_paths.js';
import { CopilotClientManager } from '../core/client.js';
import { FunctionLoader } from '../core/functions.js';
import type { QueuedMessage } from '../core/messages.js';
import type { Messenger } from '../core/messenger.js';
import { loadPermissionConfig } from '../core/permissions.js';
import { logger } from '../core/logger.js';
import { buildIncomingMessagePrompt } from '../core/prompt_helpers.js';
import type { RequestCounter } from '../core/counter.js';
import type { Scheduler } from '../core/scheduler.js';
import { BaseAgent, type ModelListing } from './base_agent.js';
import { CopilotCodeProvider, copilotProviderConfig } from './copilot.js';

type CatalogModel = {
	id: string;
	name?: string;
	billing?: { multiplier?: number | string };
	cost?: number | string;
	pricing?: Record<string, number | string | undefined>;
	supportedReasoningEfforts?: string[];
	reasoning?: string[] | string;
};

type TokenPricing = {
	input: string;
	cachedInput: string;
	output: string;
	cachedOutput: string;
};

const COPILOT_TOKEN_PRICING: Record<string, TokenPricing> = {
	// Fallback for GitHub's June 2026 token pricing until Copilot SDK
	// models.list exposes the token price fields directly.
	'gpt-4.1': { input: '$2', cachedInput: '$0.5', output: '$8', cachedOutput: '-' },
	'gpt-5 mini': { input: '$0.25', cachedInput: '$0.025', output: '$2', cachedOutput: '-' },
	'gpt-5-mini': { input: '$0.25', cachedInput: '$0.025', output: '$2', cachedOutput: '-' },
	'gpt-5.2': { input: '$1.75', cachedInput: '$0.175', output: '$14', cachedOutput: '-' },
	'gpt-5.2-codex': { input: '$1.75', cachedInput: '$0.175', output: '$14', cachedOutput: '-' },
	'gpt-5.3-codex': { input: '$1.75', cachedInput: '$0.175', output: '$14', cachedOutput: '-' },
	'gpt-5.4': { input: '$2.5', cachedInput: '$0.25', output: '$15', cachedOutput: '-' },
	'gpt-5.4 mini': { input: '$0.75', cachedInput: '$0.075', output: '$4.5', cachedOutput: '-' },
	'gpt-5.4-mini': { input: '$0.75', cachedInput: '$0.075', output: '$4.5', cachedOutput: '-' },
	'gpt-5.4 nano': { input: '$0.2', cachedInput: '$0.02', output: '$1.25', cachedOutput: '-' },
	'gpt-5.4-nano': { input: '$0.2', cachedInput: '$0.02', output: '$1.25', cachedOutput: '-' },
	'gpt-5.5': { input: '$5', cachedInput: '$0.5', output: '$30', cachedOutput: '-' },
	'claude-haiku-4.5': { input: '$1', cachedInput: '$0.1', output: '$5', cachedOutput: '$1.25' },
	'claude-sonnet-4': { input: '$3', cachedInput: '$0.3', output: '$15', cachedOutput: '$3.75' },
	'claude-sonnet-4.5': { input: '$3', cachedInput: '$0.3', output: '$15', cachedOutput: '$3.75' },
	'claude-sonnet-4.6': { input: '$3', cachedInput: '$0.3', output: '$15', cachedOutput: '$3.75' },
	'claude-opus-4.5': { input: '$5', cachedInput: '$0.5', output: '$25', cachedOutput: '$6.25' },
	'claude-opus-4.6': { input: '$5', cachedInput: '$0.5', output: '$25', cachedOutput: '$6.25' },
	'claude-opus-4.7': { input: '$5', cachedInput: '$0.5', output: '$25', cachedOutput: '$6.25' },
	'claude-opus-4.8': { input: '$5', cachedInput: '$0.5', output: '$25', cachedOutput: '$6.25' },
	'gemini-2.5-pro': { input: '$1.25', cachedInput: '$0.125', output: '$10', cachedOutput: '-' },
	'gemini-3-flash': { input: '$0.5', cachedInput: '$0.05', output: '$3', cachedOutput: '-' },
	'gemini-3.1-pro': { input: '$2', cachedInput: '$0.2', output: '$12', cachedOutput: '-' },
	'gemini-3.5-flash': { input: '$1.5', cachedInput: '$0.15', output: '$9', cachedOutput: '-' },
	'raptor-mini': { input: '$0.25', cachedInput: '$0.025', output: '$2', cachedOutput: '-' },
};

export class CopilotAgent extends BaseAgent {
	/** Shared Copilot client manager for the process. Lazily created. */
	private static sharedClientManager: CopilotClientManager | null = null;

	static getClientManager(): CopilotClientManager {
		if (!this.sharedClientManager) {
			this.sharedClientManager = new CopilotClientManager();
		}
		return this.sharedClientManager;
	}

	/** Pre-initialize the shared Copilot client to reduce first-message latency. */
	static async warmup(): Promise<void> {
		await this.getClientManager().warmup();
	}

	/** Shut down the shared Copilot client. Safe to call even if never used. */
	static async shutdownProcess(): Promise<void> {
		const mgr = this.sharedClientManager;
		if (!mgr) return;
		this.sharedClientManager = null;
		await mgr.shutdown();
	}

	static async listModels(): Promise<ModelListing> {
		const provider = copilotProviderConfig();
		let models: ModelListing['models'];
		if (provider) {
			models = await this.customModels(provider.baseUrl, provider.apiKey);
		} else {
			const client = await this.getClientManager().getClient();
			models = (await client.listModels()).map(m => this.toModelRow(m, 'github'));
		}
		return {
			models,
			columns: [
				{ key: 'id', header: 'MODEL' },
				{ key: 'inputCost', header: 'IN (CachedIn)' },
				{ key: 'outputCost', header: 'OUT (CachedOut)' },
				{ key: 'reasoning', header: 'REASONING' },
			],
			footnote: this.costFootnote(),
		};
	}

	// Keep custom model IDs and prices scoped to their endpoint.
	private static async customModels(baseUrl: string, apiKey?: string): Promise<ModelListing['models']> {
		try {
			const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
				headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
				signal: AbortSignal.timeout(2_000), // Also serves Discord autocomplete.
			});
			if (!response.ok) return [];
			const { data } = await response.json() as { data?: CatalogModel[] };
			if (!Array.isArray(data)) return [];
			return data.filter(m => typeof m?.id === 'string' && m.id.trim())
				.map(m => this.toModelRow(m, 'custom'));
		} catch {
			logger.warn('[COPILOT] Failed to fetch models from the configured provider.');
			return [];
		}
	}

	private static toModelRow(model: CatalogModel, source: 'github' | 'custom') {
		const displayName = source === 'github' ? model.name ?? model.id : model.id;
		const pricing = this.resolveTokenPricing(model, source);
		return {
			id: model.id,
			displayName,
			inputCost: this.formatInputCost(pricing),
			outputCost: this.formatOutputCost(pricing),
			reasoning: this.formatReasoningEfforts(model),
			autocompleteLabel: model.id,
		};
	}

	private static resolveTokenPricing(model: CatalogModel, source: 'github' | 'custom'): TokenPricing | undefined {
		if (model.cost != null && model.cost !== '') {
			return { input: String(model.cost), cachedInput: '-', output: '-', cachedOutput: '-' };
		}

		const input = model.pricing?.input ?? model.pricing?.prompt;
		const cachedInput = model.pricing?.cachedInput ?? model.pricing?.cached_input ?? model.pricing?.cachedPrompt ?? model.pricing?.cached_prompt;
		const output = model.pricing?.output ?? model.pricing?.completion;
		const cachedOutput = model.pricing?.cachedOutput ?? model.pricing?.cached_output ?? model.pricing?.cacheWrite ?? model.pricing?.cache_write;
		if (input != null || cachedInput != null || output != null || cachedOutput != null) {
			return {
				input: this.formatPrice(input),
				cachedInput: this.formatPrice(cachedInput),
				output: this.formatPrice(output),
				cachedOutput: this.formatPrice(cachedOutput),
			};
		}

		if (source === 'github') {
			const staticPricing = this.lookupTokenPricing(model.id) ?? this.lookupTokenPricing(model.name);
			if (staticPricing) return staticPricing;
		}

		const multiplier = model.billing?.multiplier;
		if (multiplier != null && multiplier !== '') {
			return { input: `${multiplier}x`, cachedInput: '-', output: '-', cachedOutput: '-' };
		}

		return undefined;
	}

	private static formatInputCost(pricing?: TokenPricing): string {
		if (!pricing) return '-';
		return `${pricing.input} (${pricing.cachedInput})`;
	}

	private static formatOutputCost(pricing?: TokenPricing): string {
		if (!pricing) return '-';
		return `${pricing.output} (${pricing.cachedOutput})`;
	}

	private static formatPrice(value: number | string | undefined): string {
		if (value == null || value === '') return '-';
		if (typeof value === 'number') return `$${value}`;
		return value.startsWith('$') || value === '-' ? value : `$${value}`;
	}

	private static lookupTokenPricing(modelName?: string): TokenPricing | undefined {
		if (!modelName) return undefined;
		const normalized = modelName.toLowerCase().replace(/\s+/g, '-');
		return COPILOT_TOKEN_PRICING[modelName.toLowerCase()] ?? COPILOT_TOKEN_PRICING[normalized];
	}

	private static costFootnote(): string {
		return 'Costs are $/1M tokens. CachedOut is cache-write pricing where the provider publishes it.';
	}

	private static formatReasoningEfforts(model: CatalogModel): string {
		if (Array.isArray(model.supportedReasoningEfforts)) return model.supportedReasoningEfforts.join('/') || '-';
		if (Array.isArray(model.reasoning)) return model.reasoning.join('/') || '-';
		return model.reasoning || '-';
	}

	private readonly clientManager: CopilotClientManager;
	protected readonly provider: CopilotCodeProvider;
	protected readonly providerLabel = 'Copilot';
	readonly functionLoader: FunctionLoader;

	constructor(messenger: Messenger, workspaceDir: string, model: string, counter: RequestCounter, scheduler: Scheduler | undefined, sessionKey?: string, botUserId?: string) {
		super(messenger, workspaceDir, model, counter, scheduler, sessionKey, botUserId);
		this.clientManager = CopilotAgent.getClientManager();
		const functionsDir = functionsPath(workspaceDir);
		this.functionLoader = new FunctionLoader(functionsDir, () => this.request);
		this.provider = new CopilotCodeProvider({
			channelId: messenger.channelId,
			messenger,
			workspaceDir,
			sessionKey: this.sessionKey,
			clientManager: this.clientManager,
			functionLoader: this.functionLoader,
			permissionConfig: loadPermissionConfig(),
			botUserId: this.botUserId,
			getModel: () => this.activeModel,
			getReasoningEffort: () => this.activeEffort,
			createToolContext: () => ({
				model: this.activeModel,
				request: () => this.request,
				messenger: this.messenger,
				scheduler: this.scheduler,
			}),
			buildVoicePrompt: item => this.buildPrompt([item]),
		});
	}

	protected logTag(): string {
		return this.activeModel;
	}

	async warmVoice(signal: AbortSignal): Promise<void> {
		if (!this.processingPromise) await this.provider.warmVoice(signal, this.model, this.reasoningEffort);
	}

	protected buildPrompt(items: QueuedMessage[]): string {
		return buildIncomingMessagePrompt(items, {
			workspaceDir: this.workspaceDir,
			sessionProvider: 'copilot',
			sessionVoice: this.provider.sessionVoice,
			suffix: items.some(item => !item.message.kind)
				? 'This is Discord chat. Use a tool call to deliver your reply. Plain assistant text never reaches the user.'
				: undefined,
		});
	}

	protected async sendPrompt(prompt: string, items: QueuedMessage[]) {
		const attachments = items.flatMap(item => item.attachments ?? []);
		await this.provider.sendPrompt(prompt, { attachments });
	}

	protected async recoverProvider(error: Error, interrupted: boolean) {
		if (interrupted) return false;
		const action = await this.provider.handleSendError(error);
		return action === 'retry' || action === 'connection';
	}
}
