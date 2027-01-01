import { askDiscordQuestion } from './questions.js';
import { Client, ActivityType, Routes } from 'discord.js';
import { getDiscordChannels, isChatChannel, validateScheduleTarget } from './channel.js';
import { sendDiscordMessage } from './delivery.js';
import { getDiscordHistory } from './history.js';
import { requestDiscordApi } from './api.js';
import type { DiscordApiRequest } from '../core/discord_api.js';
import { Messenger } from '../core/messenger.js';
import type { MessageInfo, ChannelInfo } from '../core/messenger.js';
import type { Reaction, ReactionAction } from '../core/reactions.js';
import { logger } from '../core/logger.js';

// Discord presence belongs to the client, while each session has a messenger.
const sessions = new WeakMap<Client, Map<DiscordMessenger, string>>();

function visibleActivity(active: Map<DiscordMessenger, string>) {
  if (!active.size) return undefined;
  // A cleared activity still represents a busy session until it goes idle.
  let text = '';
  for (const activity of active.values()) if (activity) text = activity;
  return text;
}

export class DiscordMessenger extends Messenger {
  private client: Client;

  constructor(client: Client, channelId: string) {
    super(channelId);
    this.client = client;
  }

  sendMessage(channelId: string, content?: string, replyTo?: string, imagePath?: string, interrupt?: boolean) {
    return sendDiscordMessage(this.client, { channelId, content, messageId: replyTo, imagePath, interrupt }, this.activeRequest);
  }

  async react(action: ReactionAction, { channelId, messageId, emoji }: Reaction, signal: AbortSignal) {
    // Only the authenticated Discord client constructs the URL and authorization header.
    const route = Routes.channelMessageOwnReaction(channelId, messageId, encodeURIComponent(emoji));
    if (action === 'add_reaction') await this.client.rest.put(route, { signal });
    else await this.client.rest.delete(route, { signal });
  }

  discordApi(operation: DiscordApiRequest, requesterId: string | undefined, signal: AbortSignal) {
    return requestDiscordApi(this.client, operation, requesterId, signal);
  }

  async getMessages(channelId: string, limit: number): Promise<MessageInfo[]> {
    const history = await getDiscordHistory(this.client, channelId, limit);
    return history.map(({ info }) => info);
  }

  async getChannels(serverId: string): Promise<ChannelInfo[]> {
    return getDiscordChannels(this.client, serverId);
  }

  validateScheduleTarget(channelId: string, guildId?: string) {
    return validateScheduleTarget(this.client, channelId, guildId);
  }

  protected async sendTypingIndicator(): Promise<void> {
    const channel = await this.client.channels.fetch(this.channelId);
    if (isChatChannel(channel)) {
      await channel.sendTyping();
    }
  }

  protected applyStatus(text: string): void {
    this.updatePresence(text);
  }

  protected applyIdle(): void {
    this.updatePresence(undefined);
  }

  private updatePresence(text: string | undefined): void {
    let active = sessions.get(this.client);
    if (!active) {
      if (text === undefined) return;
      active = new Map();
      sessions.set(this.client, active);
    }
    const previous = visibleActivity(active);
    // Reinsert to keep the most recently updated session last.
    active.delete(this);
    if (text !== undefined) active.set(this, text);
    const next = visibleActivity(active);
    if (next === previous || !this.client.user) return;
    if (next === undefined) logger.log('[Discord] Presence: idle');
    this.client.user.setPresence({
      status: next === undefined ? 'idle' : 'online',
      activities: next ? [{ name: next, type: ActivityType.Custom }] : [],
    });
  }

  async sendError(message: string): Promise<void> {
    try {
      const channel = await this.client.channels.fetch(this.channelId);
      if (isChatChannel(channel)) {
        await channel.send(`⚠️ Error: ${message.slice(0, 200)}`);
      }
    } catch { /* ignore */ }
  }

  private questionTarget() {
    return this.activeRequest ?? { channelId: this.channelId, requesterId: this.requesterId };
  }

  async requestConfirmation(prompt: string, timeoutMs: number) {
    const result = await askDiscordQuestion(this.client, this.questionTarget(), { question: prompt },
      { mode: 'confirm', timeoutMs, pause: this.pauseForInput });
    if (result.answer === '✅') return true;
    if (result.answer === '❌') return false;
    return undefined;
  }

  async requestUserInput(question: string, choices?: string[], allowFreeform?: boolean, mode?: 'approval') {
    const { answer, wasFreeform } = await askDiscordQuestion(this.client, this.questionTarget(),
      { question, options: choices?.map(label => ({ label })), allowFreeform }, { mode, pause: this.pauseForInput });
    return { answer, wasFreeform };
  }
}
