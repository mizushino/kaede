import { forgetTools } from '../mcp/bridge.js';
import path from 'path';
import type { Messenger } from '../core/messenger.js';
import type { QueuedMessage } from '../core/messages.js';
import type { RequestCounter } from '../core/counter.js';
import type { Scheduler } from '../core/scheduler.js';
import { getClaudeDiscordPromptSignatures } from '../core/tool_contract.js';
import { bindMcpQueue } from '../core/queue_state.js';
import { buildIncomingMessagePrompt } from '../core/prompt_helpers.js';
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
  /** Optional extra lines appended to the prompt suffix (provider-specific guidance). */
  extraPromptLines?: string[];
}

/**
 * Shared agent implementation for providers that route Discord tools through
 * the Kaede MCP server (currently Claude and Codex). Differences between
 * providers are passed in via {@link McpAgentConfig}.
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
    const baseLines = [
      `You are an AI agent running inside ${this.provider.getRuntimeLabel()}.`,
      `Your working directory is ${path.resolve(this.workspaceDir)}.`,
      'Only respond to messages directed at you based on context.',
      'Use the Discord MCP tool to send responses. Preferred tool names are:',
      ...getClaudeDiscordPromptSignatures(),
      'If your provider exposes these tools with different names, use the equivalent Discord send_message tool.',
      'When you need clarification or want the user to choose from options, prefer the Discord ask_user tool instead of only describing a question in plain text.',
      ...(this.config.extraPromptLines ?? []),
      'If send_message reports queued/new_messages_waiting, treat the current reply as stale and do not force it out.',
      'When replying, use the channelId from the message and include messageId when replying to a specific message.',
    ];
    return buildIncomingMessagePrompt(items, {
      workspaceDir: this.workspaceDir,
      includeAttachments: true,
      fileNoteTemplate: '\n\nAttached files (read them from disk if needed): {files}',
      suffix: baseLines.join('\n'),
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
