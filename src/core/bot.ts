import { functionsPath, storageRoot } from './workspace_paths.js';
import { areScheduleManagementToolsEnabled } from './tool_features.js';
import type { ModelListing } from '../providers/base_agent.js';
import type { ContextUsageInfo, ReasoningEffort } from '../providers/provider.js';
import { RequestCounter } from './counter.js';
import type { Scheduler } from './scheduler.js';
import type { IncomingMessage, PrepareMessage, VoiceDraft } from './messages.js';
import type { Messenger } from './messenger.js';
import fs from 'fs';
import path from 'path';
import { logger } from './logger.js';
import { runtimeConfig, providers } from './config.js';
import { killAllAcpChildren } from '../providers/acp_children.js';

export type SessionScope = ReturnType<typeof runtimeConfig>['scope'];
export const AGENT_PROVIDER_TYPES = providers;
export type AgentProviderType = typeof AGENT_PROVIDER_TYPES[number];

const PROVIDER_SDK_PACKAGE: Record<AgentProviderType, string> = {
  copilot: '@github/copilot-sdk',
  claude: '@anthropic-ai/claude-agent-sdk @anthropic-ai/claude-code',
  codex: '@openai/codex-sdk',
  antigravity: '@agentclientprotocol/sdk',
  acp: '@agentclientprotocol/sdk',
};

export interface Agent {
  model: string;
  reasoningEffort?: ReasoningEffort | '';
  messenger: Messenger;
  warmVoice?(signal: AbortSignal): Promise<void>;
  voiceDraft?(signal: AbortSignal): VoiceDraft | undefined;
  setModel(model: string, reasoningEffort?: ReasoningEffort | ''): Promise<void>;
  processMessage(message: IncomingMessage, attachments: string[], files?: string[], prepare?: PrepareMessage): Promise<void>;
  getContextUsage(): Promise<ContextUsageInfo | null>;
  dispose(): Promise<void>;
  deleteSession(): Promise<void>;
}

type AgentClass = {
  new (
    messenger: Messenger,
    workspaceDir: string,
    model: string,
    counter: RequestCounter,
    scheduler: Scheduler | undefined,
    sessionKey?: string,
    botUserId?: string,
  ): Agent;
  warmup?: () => Promise<void>;
  shutdownProcess?: () => Promise<void>;
  listModels?: () => Promise<ModelListing>;
};

export abstract class Bot {
  protected readonly workspaceDir: string;
  protected readonly temporaryDir: string;
  protected readonly configDir: string;
  protected readonly functionsDir: string;
  protected readonly agentName: string;
  protected readonly providerType: AgentProviderType;
  protected readonly model: string;
  protected readonly sessionScope: SessionScope;
  protected readonly counter: RequestCounter;
  protected scheduler?: Scheduler;
  protected sessions = new Map<string, Agent>();
  private readonly clearing = new Map<string, Promise<Agent>>();
  private shutdownTask?: Promise<void>;
  private exiting = false;
  protected get shuttingDown() { return this.shutdownTask !== undefined; }
  private processedMessages = new Set<string>();

  constructor() {
    const config = runtimeConfig();
    this.workspaceDir = config.workspace;
    this.temporaryDir = config.temp;
    this.functionsDir = functionsPath(config.workspace);
    this.agentName = config.name;
    this.configDir = config.config;
    this.providerType = config.provider;
    this.model = config.model;
    this.sessionScope = config.scope;
    this.counter = new RequestCounter(this.configDir);
    fs.mkdirSync(this.workspaceDir, { recursive: true });
    fs.mkdirSync(this.temporaryDir, { recursive: true });
    fs.mkdirSync(this.configDir, { recursive: true });
    logger.log(`[BOT] Agent name: ${this.agentName}`);
    logger.log(`[BOT] Provider: ${this.providerType}`);
    logger.log(`[BOT] Config dir: ${this.configDir}`);
    logger.log(`[BOT] Session scope: ${this.sessionScope}`);
  }

  protected abstract createMessenger(channelId: string): Messenger;
  protected abstract getBotId(): string;

  /**
   * Lazily-loaded agent constructor for the active provider. Populated by
   * `loadAgentClass()` on first need so that SDKs for unselected providers
   * are never imported.
   */
  protected agentClass: AgentClass | null = null;

  /**
   * Loads the agent class for the active provider via dynamic import. The
   * provider's SDK is listed in `optionalDependencies`, so this is the point
   * where a missing SDK surfaces a clear error.
   */
  protected async loadAgentClass(): Promise<void> {
    if (this.agentClass) return;
    const sdkName = PROVIDER_SDK_PACKAGE[this.providerType];
    try {
      switch (this.providerType) {
        case 'copilot': {
          const mod = await import('../providers/copilot_agent.js');
          this.agentClass = mod.CopilotAgent;
          return;
        }
        case 'claude': {
          const mod = await import('../providers/claude_agent.js');
          this.agentClass = mod.ClaudeAgent;
          return;
        }
        case 'codex': {
          const mod = await import('../providers/codex_agent.js');
          this.agentClass = mod.CodexAgent;
          return;
        }
        case 'antigravity': {
          const mod = await import('../providers/antigravity_agent.js');
          this.agentClass = mod.AntigravityAgent;
          return;
        }
        case 'acp': {
          const mod = await import('../providers/acp_generic_agent.js');
          this.agentClass = mod.GenericAcpAgent;
          return;
        }
      }
    } catch (err) {
      const code = (err as { code?: string }).code;
      const message = (err as Error).message ?? '';
      if (
        code === 'ERR_MODULE_NOT_FOUND' ||
        code === 'MODULE_NOT_FOUND' ||
        message.includes(sdkName)
      ) {
        throw new Error(
          `Optional dependency "${sdkName}" is required for provider "${this.providerType}" but is not installed. ` +
          `Install it with: npm install ${sdkName}`,
        );
      }
      throw err;
    }
  }

  protected isDuplicate(messageId: string): boolean {
    if (this.processedMessages.has(messageId)) return true;
    this.processedMessages.add(messageId);
    if (this.processedMessages.size > 1000) {
      this.processedMessages = new Set([...this.processedMessages].slice(-500));
    }
    return false;
  }

  protected scopeForGuild(_guildId: string): SessionScope {
    return this.sessionScope;
  }

  protected resolveSessionKey(channelId: string, guildId?: string): string {
    // Keep existing channel and server keys. A DM never joins a shared guild session.
    if (guildId) {
      const scope = this.scopeForGuild(guildId);
      if (scope === 'global') return `${this.agentName}_global`;
      if (scope === 'server') return `${this.agentName}_${guildId}`;
    }
    return `${this.agentName}_${channelId}`;
  }

  /**
   * Pre-initialize the active provider's resources (e.g. shared SDK client)
   * to reduce first-message latency. Safe to call multiple times.
   */
  async warmupProvider(): Promise<void> {
    await this.loadAgentClass();
    if (this.shuttingDown) return;
    if (this.agentClass && typeof this.agentClass.warmup === 'function') {
      await this.agentClass.warmup();
    }
  }

  protected getOrCreateAgent(channelId: string, guildId?: string): Promise<Agent> {
    return this.openAgent(channelId, () => this.resolveSessionKey(channelId, guildId));
  }

  private async openAgent(channelId: string, resolveKey: () => string): Promise<Agent> {
    if (this.shuttingDown) throw new Error('Bot is shutting down');
    const sessionKey = resolveKey();
    if (!this.agentClass || this.clearing.has(sessionKey)) {
      if (!this.agentClass) await this.loadAgentClass();
      // The caller of /clear handles any deletion error. New requests still
      // need a fresh agent, even if it must resume the old conversation.
      while (this.clearing.has(sessionKey)) await this.clearing.get(sessionKey)!.catch(() => {});
      // Shutdown may have taken its snapshot while we waited for import or /clear.
      if (this.shuttingDown) throw new Error('Bot is shutting down');
      if (resolveKey() !== sessionKey) {
        throw new Error('Conversation scope changed while opening the session');
      }
    }
    let agent = this.sessions.get(sessionKey);
    if (!agent) {
      logger.log(`[BOT] Creating ${this.providerType} agent (model: ${this.model || 'default'}) for session ${sessionKey}`);
      agent = this.createAgent(this.createMessenger(channelId), sessionKey);
      this.sessions.set(sessionKey, agent);
    }
    return agent;
  }

  protected clearAgent(channelId: string, guildId?: string): Promise<Agent> {
    return this.clearSession(this.resolveSessionKey(channelId, guildId), channelId);
  }

  protected clearSession(sessionKey: string, channelId: string): Promise<Agent> {
    if (this.shuttingDown) return Promise.reject(new Error('Bot is shutting down'));
    const pending = this.clearing.get(sessionKey);
    if (pending) return pending;
    const reset = this.deleteAgent(sessionKey, channelId).finally(() => this.clearing.delete(sessionKey));
    this.clearing.set(sessionKey, reset);
    return reset;
  }

  private async deleteAgent(sessionKey: string, channelId: string): Promise<Agent> {
    let agent = this.sessions.get(sessionKey);
    if (agent) {
      this.sessions.delete(sessionKey);
    } else {
      // If agent is not in memory, we still need to clear its persistent state.
      // We lazily load the agent class and create a temporary instance to call deleteSession.
      await this.loadAgentClass();
      agent = this.createAgent(this.createMessenger(channelId), sessionKey);
    }
    await agent.dispose();
    await agent.deleteSession();
    return agent;
  }

  abstract start(): Promise<void>;

  private createAgent(messenger: Messenger, sessionKey: string): Agent {
    const AgentCtor = this.agentClass;
    if (!AgentCtor) {
      throw new Error('Agent class not loaded; call loadAgentClass() first.');
    }
    return new AgentCtor(
      messenger,
      this.workspaceDir,
      this.model,
      this.counter,
      this.scheduler,
      sessionKey,
      this.getBotId(),
    );
  }

  protected async prepareScheduler() {
    const file = path.join(this.configDir, 'schedules.json');
    if (!areScheduleManagementToolsEnabled()) {
      // Disabling management leaves existing active tasks running.
      try {
        if (!fs.existsSync(storageRoot(file, true))) return;
        const saved: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Array.isArray(saved) && !saved.some(entry => entry?.enabled === true)) return;
      } catch {
        logger.warn('[Scheduler] Cannot read existing schedules. Check the schedule file.');
        return;
      }
    }
    const { Scheduler } = await import('./scheduler.js');
    if (this.shuttingDown) return;
    this.scheduler = new Scheduler(file, (entry, isCurrent) => this.onScheduleFire(entry, isCurrent));
  }

  /** Called by Scheduler when a cron job fires. */
  private async onScheduleFire(entry: import('./scheduler.js').ScheduleEntry, isCurrent: () => boolean): Promise<void> {
    if (this.shuttingDown) return;
    try {
      await this.createMessenger(entry.channelId).validateScheduleTarget(entry.channelId, entry.guildId);
    } catch {
      logger.warn(`[BOT] Schedule skipped: check target channel and permissions for "${entry.id}"`);
      return;
    }
    if (this.shuttingDown || !isCurrent()) return;
    // A scheduled task has no Discord requester. Its stored guild ID must
    // never grant access to the server's shared conversation.
    const agent = await this.openAgent(entry.channelId, () => `${this.agentName}_schedule_${entry.channelId}`);
    if (this.shuttingDown || !isCurrent()) return;
    logger.log(`[BOT] Schedule fired: "${entry.id}" → ch:${entry.channelId}`);
    const incoming = {
      kind: 'schedule' as const,
      id: `schedule_${entry.id}_${Date.now()}`,
      channelId: entry.channelId,
      author: 'scheduler',
      content: entry.prompt,
    };
    try {
      await agent.processMessage(incoming, [], []);
    } catch (err) {
      logger.error(`[BOT] Schedule processing failed for "${entry.id}"`);
    }
  }

  async shutdownAndExit(code = 0): Promise<void> {
    if (this.exiting) return;
    this.exiting = true;
    // A supervisor switch needs its original exit code even if a provider
    // hangs during disposal. Keep the deadline alive until shutdown settles.
    const forceTimer = setTimeout(() => {
      logger.error('[BOT] Forced exit after timeout');
      killAllAcpChildren();
      this.counter.flush();
      process.exit(code);
    }, 8_000);
    try {
      await this.shutdown();
    } catch {
      logger.error('[BOT] Failed to shut down cleanly');
      this.counter.flush();
    } finally {
      clearTimeout(forceTimer);
    }
    process.exit(code);
  }

  shutdown(): Promise<void> {
    // Close admission synchronously, even for callbacks fired by the cleanup itself.
    return this.shutdownTask ??= Promise.resolve().then(() => this.shutdownResources());
  }

  protected async shutdownResources(): Promise<void> {
    logger.log('[BOT] Shutting down...');
    this.scheduler?.dispose();
    await Promise.allSettled(this.clearing.values());
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    const results = await Promise.allSettled(sessions.map(async agent => agent.dispose()));
    if (results.some(result => result.status === 'rejected')) logger.warn('[BOT] Failed to close one or more sessions');
    // Leave time for provider and gateway cleanup before the 8 s exit deadline.
    await this.counter.flushAfterDeliveries(5_000);
    if (this.agentClass && typeof this.agentClass.shutdownProcess === 'function') {
      await this.agentClass.shutdownProcess();
    }
    logger.log('[BOT] Disconnected');
  }
}
