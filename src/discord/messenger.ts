import { askDiscordQuestion } from './questions.js';
import { Client, ActivityType, Routes, TextChannel, ThreadChannel } from 'discord.js';
import { sendDiscordMessage } from './delivery.js';
import { Messenger } from '../core/messenger.js';
import type { MessageInfo, ChannelInfo } from '../core/messenger.js';
import type { Reaction, ReactionAction } from '../core/reactions.js';
import { logger } from '../core/logger.js';

export class DiscordMessenger extends Messenger {
  private client: Client;

  constructor(client: Client, channelId: string) {
    super(channelId);
    this.client = client;
  }

  async sendMessage(channelId: string, content?: string, replyTo?: string, imagePath?: string): Promise<number> {
    const sent = await sendDiscordMessage(this.client, { channelId, content, messageId: replyTo, imagePath }, this.activeRequest);
    return sent.count;
  }

  async react(action: ReactionAction, { channelId, messageId, emoji }: Reaction, signal: AbortSignal) {
    // Only the authenticated Discord client constructs the URL and authorization header.
    const route = Routes.channelMessageOwnReaction(channelId, messageId, encodeURIComponent(emoji));
    if (action === 'add_reaction') await this.client.rest.put(route, { signal });
    else await this.client.rest.delete(route, { signal });
  }

  async getMessages(channelId: string, limit: number): Promise<MessageInfo[]> {
    const channel = await this.client.channels.fetch(channelId);
    if (!channel || !(channel instanceof TextChannel || channel instanceof ThreadChannel)) {
      throw new Error('Channel not found or not a text channel');
    }

    const messages = await channel.messages.fetch({ limit });
    return Array.from(messages.values()).map(msg => ({
      id: msg.id,
      author: msg.author.username,
      content: msg.content,
      timestamp: msg.createdAt.toISOString(),
    }));
  }

  async getChannels(serverId: string): Promise<ChannelInfo[]> {
    const guild = await this.client.guilds.fetch(serverId);
    const channels = await guild.channels.fetch();
    return Array.from(channels.values())
      .filter(ch => ch !== null)
      .map(ch => ({
        id: ch!.id,
        name: ch!.name,
        type: ch!.type,
      }));
  }

  protected async sendTypingIndicator(): Promise<void> {
    const channel = await this.client.channels.fetch(this.channelId);
    if (channel instanceof TextChannel || channel instanceof ThreadChannel) {
      await channel.sendTyping();
    }
  }

  protected applyStatus(text: string): void {
    if (!this.client.user) return;
    this.client.user.setPresence({
      status: 'online',
      activities: text ? [{ name: text, type: ActivityType.Custom }] : [],
    });
  }

  protected applyIdle(): void {
    if (!this.client.user) return;
    logger.log('[Discord] Presence: idle');
    this.client.user.setPresence({ status: 'idle', activities: [] });
  }

  async sendError(message: string): Promise<void> {
    try {
      const channel = await this.client.channels.fetch(this.channelId);
      if (channel instanceof TextChannel || channel instanceof ThreadChannel) {
        await channel.send(`⚠️ Error: ${message.slice(0, 200)}`);
      }
    } catch { /* ignore */ }
  }

  private questionTarget() {
    return this.activeRequest ?? { channelId: this.channelId, requesterId: this.requesterId };
  }

  async requestApproval(prompt: string, timeoutMs: number): Promise<boolean> {
    const result = await askDiscordQuestion(this.client, this.questionTarget(), { question: prompt },
      { mode: 'confirm', timeoutMs, pause: this.pauseForInput });
    return result.answer === '✅';
  }

  async requestUserInput(question: string, choices?: string[], allowFreeform?: boolean, mode?: 'approval') {
    const { answer, wasFreeform } = await askDiscordQuestion(this.client, this.questionTarget(),
      { question, options: choices?.map(label => ({ label })), allowFreeform }, { mode, pause: this.pauseForInput });
    return { answer, wasFreeform };
  }
}
