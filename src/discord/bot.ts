import { serveTools } from '../mcp/bridge.js';
import { createTools } from '../mcp/tools.js';
import { FunctionService } from '../core/function_service.js';
import {
  ApplicationCommandType, Client, GatewayIntentBits, MessageFlags, Partials, REST, RESTEvents, Routes,
  type RESTGetAPIApplicationCommandsResult,
} from 'discord.js';
import type { startGrowth } from './growth.js';
import { growthEnabled, hasDiscordToken, sessionScope, voiceSilenceMs } from '../core/config.js';
import { GuildOverrides } from './guild_overrides.js';
import { Bot } from '../core/bot.js';
import type { Messenger } from '../core/messenger.js';
import { DiscordMessenger } from './messenger.js';
import { PromptLoader } from '../core/prompts.js';
import { logger } from '../core/logger.js';
import { ResponseFilter } from './response_filter.js';
import { complete, definitions, dispatch } from './commands/index.js';
import { commandForConversation } from './commands/conversation.js';
import type { Commands } from './commands/types.js';
import { pruneAttachments } from '../security/attachments.js';
import { processConversation, receive, type MessageContext } from './messages.js';
import type { VoiceChat } from './voice/chat.js';

export class DiscordBot extends Bot {
  readonly discord: Client;
  private closeBridge?: () => void;
  private readonly attachmentSweep: NodeJS.Timeout;
  private growth?: ReturnType<typeof startGrowth>;
  private readonly scopes = new GuildOverrides('session-scopes.json', sessionScope);
  private voice?: VoiceChat;
  private readonly functions = new FunctionService(this.functionsDir);
  private promptLoader: PromptLoader;
  private responseFilter: ResponseFilter;

  constructor() {
    super();
    this.responseFilter = new ResponseFilter(this.configDir);
    this.discord = new Client({
      // Ratings can arrive after restart, with neither the answer nor the user cached.
      partials: growthEnabled() ? [Partials.Message, Partials.Reaction, Partials.User] : [],
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMessageReactions,
        ...(process.env.VOICE_ENABLED === '1' ? [GatewayIntentBits.GuildVoiceStates] : []),
      ],
    });

    // Initialize prompt loader
    this.promptLoader = new PromptLoader(this.workspaceDir);

    const sweep = () => void pruneAttachments(this.temporaryDir).catch(() => logger.warn('[BOT] Could not clean up expired attachments'));
    sweep();
    this.attachmentSweep = setInterval(sweep, 60 * 60 * 1000).unref();
  }

  protected createMessenger(channelId: string): Messenger {
    return new DiscordMessenger(this.discord, channelId);
  }

  protected getBotId(): string {
    return this.discord.user?.id ?? '';
  }

  private messageContext(): MessageContext {
    return {
      filter: this.responseFilter, voice: this.voice, growth: this.growth?.channels, temp: this.temporaryDir, model: this.model,
      duplicate: id => this.isDuplicate(id),
      commandFor: (guildId, message, agent, invitation) =>
        commandForConversation(this.commands(), this.discord.guilds.cache.get(guildId), message, agent, invitation),
      agent: (channel, guild) => this.getOrCreateAgent(channel, guild),
    };
  }

  private commands(): Commands {
    const channels = this.growth?.channels;
    return {
      voice: this.voice,
      voiceHistory: channels && ((channel, user) => channels.forChannel(channel).voiceHistory(user)),
      responseFilter: this.responseFilter, promptLoader: this.promptLoader, functions: this.functions,
      scheduler: this.scheduler, counter: this.counter, providerType: this.providerType, model: this.model,
      shutdownAndExit: code => this.shutdownAndExit(code),
      sessionScope: i => i.guildId ? this.scopeForGuild(i.guildId) : 'personal',
      setSessionScope: (guildId, scope) => this.scopes.set(guildId, scope),
      learning: !!this.growth, growth: async i => this.growth?.handle(i),
      agent: i => this.getOrCreateAgent(i.channelId, i.guildId ?? undefined),
      current: i => this.sessions.get(this.resolveSessionKey(i.channelId, i.guildId ?? undefined)),
      clear: i => this.clearAgent(i.channelId, i.guildId ?? undefined),
      models: () => this.getModelListing(),
    };
  }

  private async registerSlashCommands() {
    if (!this.discord.user || !process.env.DISCORD_BOT_TOKEN) return;
    try {
      const body = await definitions(this.commands());
      if (this.shuttingDown) return;
      let requestedDelay: Promise<number> | undefined;
      const rest = new REST({
        // The daily create limit in the JSON body can outlast the route
        // cooldown in the headers. discord.js sleeps for sublimits itself.
        async rejectOnRateLimit({ global, sublimitTimeout, retryAfter, timeToReset }) {
          const wait = Math.max(retryAfter, await requestedDelay ?? 0);
          requestedDelay = undefined;
          if (!global && wait > timeToReset && wait > sublimitTimeout) {
            await new Promise(resolve => setTimeout(resolve, wait - sublimitTimeout));
          }
          return false;
        },
      }).setToken(process.env.DISCORD_BOT_TOKEN);
      rest.on(RESTEvents.Response, (_, response) => {
        if (response.status !== 429) return;
        requestedDelay = response.json().then(data => {
          const seconds = (data as { retry_after?: number })?.retry_after;
          return seconds && Number.isFinite(seconds) ? Math.ceil(seconds * 1000) : 0;
        }).catch(() => 0);
        logger.warn('[BOT] Slash command registration rate limited. Waiting to retry.');
      });
      const route = Routes.applicationCommands(this.discord.user.id);
      // Add missing commands one at a time so rate-limited recovery can make
      // progress even when Discord won't accept the entire list at once.
      const current = await rest.get(route) as RESTGetAPIApplicationCommandsResult;
      const installed = new Set(current.filter(c => c.type === ApplicationCommandType.ChatInput).map(c => c.name));
      for (const command of body) {
        if (this.shuttingDown) return;
        if (!installed.has(command.name)) await rest.post(route, { body: command });
      }
      // Update existing definitions and retire disabled commands at startup.
      // Clearing on shutdown would consume the daily create quota on restart.
      if (this.shuttingDown) return;
      if (current.length) await rest.put(route, { body });
      logger.log(`[BOT] Successfully registered ${body.length} slash commands`);
    } catch { logger.error('[BOT] Failed to register slash commands'); }
  }

  private async getModelListing(): Promise<import('../providers/base_agent.js').ModelListing> {
    await this.loadAgentClass();
    if (this.shuttingDown) throw new Error('Bot is shutting down');
    const AgentCtor = this.agentClass as { listModels?: () => Promise<import('../providers/base_agent.js').ModelListing> };
    if (!AgentCtor.listModels) {
      return { models: [], columns: [{ key: 'id', header: 'MODEL' }] };
    }
    return AgentCtor.listModels();
  }

  private resetGrowthSession = async (session: string, channelId: string) => {
    // Remove only the legacy personal session. Individual learning changes
    // must never clear the shared conversation.
    await this.clearSession(this.agentName + '_growth_' + session, channelId);
  };

  protected override scopeForGuild(guildId: string) {
    // A broken override file must not widen a channel to server-wide sharing.
    return this.scopes.get(guildId, 'channel') ?? this.sessionScope;
  }

  private setupEventHandlers(start?: typeof startGrowth): void {
    this.discord.once('clientReady', async () => {
      if (this.shuttingDown) return;
      logger.log(`[BOT] Ready as ${this.discord.user?.tag}`);
      this.discord.user?.setPresence({ status: 'idle', activities: [] });
      if (start) {
        try {
          this.growth = start(this.discord, this.configDir, this.resetGrowthSession);
        } catch {
          logger.error('[Growth] Check GROWTH_CHAT_URL and CONFIG_DIR. Learning disabled.');
        }
      }
      await this.registerSlashCommands();
    });

    this.discord.on('interactionCreate', async i => {
      if (this.shuttingDown) return;
      try {
        if (i.isAutocomplete()) await complete(this.commands(), i);
        else if (i.isChatInputCommand()) await dispatch(this.commands(), i);
      } catch {
        logger.warn('[BOT] Discord command failed');
        if (i.isAutocomplete() && !i.responded) await i.respond([]).catch(() => {});
        if (i.isChatInputCommand()) {
          const content = 'コマンドを実行できませんでした。設定と権限を確認してください。';
          if (i.deferred) await i.editReply(content).catch(() => {});
          else if (!i.replied) await i.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
        }
      }
    });

    this.discord.on('messageCreate', message => {
      if (this.shuttingDown) return;
      void receive(this.messageContext(), message).catch(() => logger.warn('[BOT] Could not process incoming message'));
    });
  }

  async start(): Promise<void> {
    if (this.shuttingDown) return;
    const token = process.env.DISCORD_BOT_TOKEN;
    if (!hasDiscordToken(token)) {
      logger.error('[BOT] No token found in environment');
      process.exit(1);
    }

    try {
      if (process.env.VOICE_ENABLED === '1') {
        const { VoiceChat } = await import('./voice/chat.js');
        if (this.shuttingDown) return;
        logger.log(`[Voice] 発話終了と判定する無音時間は ${voiceSilenceMs()} ms です。`);
        this.voice = new VoiceChat(this.discord, (message, guildId, attachments) =>
          processConversation(this.messageContext(), message, guildId, attachments),
          undefined, undefined, async (channel, guild, _user, signal) => {
            const prefillCopilot = this.providerType === 'copilot' && process.env.COPILOT_PROVIDER_BASE_URL;
            if (this.providerType !== 'codex' && !prefillCopilot) return;
            const agent = await this.getOrCreateAgent(channel, guild);
            if (!signal.aborted) await agent.warmVoice?.(signal);
          }, this.providerType === 'codex' ? (channel, guild, signal) => {
            const session = this.resolveSessionKey(channel, guild);
            return this.sessions.get(session)?.voiceDraft?.(signal);
          } : undefined);
      }
      // Only the voice client needs this credential. Do not inherit it into provider tools.
      delete process.env.VOICE_API_KEY;
      const startGrowth = growthEnabled() ? (await import('./growth.js')).startGrowth : undefined;
      if (this.shuttingDown) return;
      this.setupEventHandlers(startGrowth);
      await this.prepareScheduler();
      if (this.shuttingDown) return;
      // Surfaces missing-SDK errors early and warms shared resources
      // (e.g. the Copilot client) before the bot accepts traffic.
      if (this.providerType !== 'copilot') {
        const close = await serveTools(createTools(this.discord, this.scheduler, this.functions));
        if (this.shuttingDown) return close();
        this.closeBridge = close;
      }
      await this.warmupProvider();
      if (this.shuttingDown) return;
      await this.discord.login(token);
      if (this.shuttingDown) return;
      this.scheduler?.restore();
      logger.log('[BOT] Connected to Discord');
    } catch (error) {
      if (this.shuttingDown) return;
      logger.error('[BOT] Failed to connect:', error);
      process.exit(1);
    }
  }

  protected override async shutdownResources(): Promise<void> {
    clearInterval(this.attachmentSweep);
    this.voice?.close();
    this.voice = undefined;
    this.growth?.stop();
    this.closeBridge?.();
    try {
      await super.shutdownResources();
    } finally {
      await this.discord.destroy();
    }
  }
}
