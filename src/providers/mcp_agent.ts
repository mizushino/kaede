import { forgetTools } from '../mcp/bridge.js';
import type { Messenger } from '../core/messenger.js';
import type { QueuedMessage } from '../core/messages.js';
import type { RequestCounter } from '../core/counter.js';
import type { Scheduler } from '../core/scheduler.js';
import { bindMcpQueue } from '../core/queue_state.js';
import { buildIncomingMessagePrompt, discordInstructions } from '../core/prompt_helpers.js';
import { BaseProvider } from './provider.js';
import { BaseAgent } from './base_agent.js';
import { logger } from '../core/logger.js';

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

export interface ProviderConstructorArgs {
  channelId: string;
  messenger: Messenger;
  workspaceDir: string;
  sessionKey: string;
}

export interface McpAgentConfig {
  /** Short identifier used in log tags (e.g. "claude", "codex"). */
  providerName: string;
  /** Factory that creates a fresh provider instance for each session/retry. */
  createProvider: (args: ProviderConstructorArgs) => BaseProvider;
  /** Substring matched against error messages to classify auth failures as fatal. */
  fatalAuthErrorMatch: string;
}

/**
 * Shared agent implementation for providers that route Discord tools through
 * the Kaede MCP server. Provider differences are passed in via {@link McpAgentConfig}.
 */
export class McpAgent extends BaseAgent {
  private readonly config: McpAgentConfig;
  protected provider: BaseProvider;

  constructor(
    config: McpAgentConfig,
    messenger: Messenger,
    workspaceDir: string,
    model: string,
    counter: RequestCounter,
    scheduler: Scheduler,
    sessionKey?: string,
    botUserId?: string,
  ) {
    super(messenger, workspaceDir, model, counter, scheduler, sessionKey, botUserId);
    this.config = config;
    this.provider = this.spawnProvider();
  }

  sendToTerminal(text: string): void {
    this.provider.sendToTerminal(text);
  }

  protected logTag(): string {
    return `${this.config.providerName}:${this.model || 'default'}`;
  }

  protected buildPrompt(items: QueuedMessage[]): string {
    return buildIncomingMessagePrompt(items, {
      workspaceDir: this.workspaceDir,
      includeAttachments: true,
      suffix: discordInstructions('mcp'),
    });
  }

  protected async attemptSend(items: QueuedMessage[], attempt: number): Promise<'done' | 'retry' | 'fatal'> {
    const tag = this.logTag();
    try {
      const prompt = this.buildPrompt(items);
      logger.log(`[${tag}] Sending prompt (attempt ${attempt})`);

      this.counter.startRequest(tag, items.length);
      const unbindQueue = bindMcpQueue(this.sessionKey, this.queue, this.model);
      try {
        await this.provider.sendPrompt(prompt, {
          model: this.model || undefined,
          reasoningEffort: this.reasoningEffort || undefined,
        });
      } finally {
        unbindQueue();
        this.counter.finalizeRequest();
      }

      logger.log(`[${tag}] Prompt completed`);
      return 'done';
    } catch (err) {
      const msg = (err as Error).message || '';
      logger.log(`[${tag}] Attempt ${attempt}/${this.maxRetries} failed: ${msg.slice(0, 120)}`);

      this.provider.dispose();
      const isFatal = msg.toLowerCase().includes(this.config.fatalAuthErrorMatch.toLowerCase()) || attempt >= this.maxRetries;
      this.provider = this.spawnProvider();

      if (isFatal) {
        logger.error(`[${tag}] Error:`, err);
        await this.messenger.sendError(msg);
        return 'fatal';
      }

      return 'retry';
    }
  }

  async dispose(): Promise<void> {
    forgetTools(this.sessionKey);
    await super.dispose();
  }

  private spawnProvider(): BaseProvider {
    return this.config.createProvider({
      channelId: this.messenger.channelId,
      messenger: this.messenger,
      workspaceDir: this.workspaceDir,
      sessionKey: this.sessionKey,
    });
  }
}
