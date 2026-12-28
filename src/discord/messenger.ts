import { askDiscordQuestion, canApprove } from './questions.js';
import { Client, ActivityType, TextChannel, ThreadChannel, AttachmentBuilder } from 'discord.js';
import { attachmentBytes } from '../security/attachments.js';
import path from 'path';
import { Messenger } from '../core/messenger.js';
import type { MessageInfo, ChannelInfo } from '../core/messenger.js';
import { logger } from '../core/logger.js';

export class DiscordMessenger extends Messenger {
  private client: Client;

  constructor(client: Client, channelId: string) {
    super(channelId);
    this.client = client;
  }

  async sendMessage(channelId: string, content?: string, replyTo?: string, imagePath?: string): Promise<number> {
    const channel = await this.client.channels.fetch(channelId);
    if (!channel || !(channel instanceof TextChannel || channel instanceof ThreadChannel)) {
      throw new Error('Channel not found or not a text channel');
    }

    const files: AttachmentBuilder[] = [];
    if (imagePath) {
      const fileData = await attachmentBytes(imagePath);
      files.push(new AttachmentBuilder(fileData, { name: path.basename(imagePath) }));
    }

    const chunks = content ? this.splitMessage(content) : [''];

    for (let i = 0; i < chunks.length; i++) {
      const options: Record<string, unknown> = {};
      if (chunks[i]) options.content = chunks[i];
      if (i === 0 && replyTo) {
        options.reply = { messageReference: replyTo, failIfNotExists: false };
      }
      if (i === chunks.length - 1 && files.length > 0) {
        options.files = files;
      }
      await channel.send(options);
    }

    return chunks.length;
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

  async requestApproval(prompt: string, timeoutMs: number): Promise<boolean> {
    const channel = await this.client.channels.fetch(this.channelId);
    if (!channel || !(channel instanceof TextChannel || channel instanceof ThreadChannel)) {
      throw new Error('Channel not found');
    }

    const msg = await channel.send(prompt);
    await msg.react('✅');
    await msg.react('❌');

    const botId = this.client.user?.id;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const collector = msg.createReactionCollector({
        filter: (reaction, user) => {
          if (user.bot || user.id === botId) return false;
          if (!canApprove(user.id)) return false;
          return reaction.emoji.name === '✅' || reaction.emoji.name === '❌';
        },
        max: 1,
        time: timeoutMs,
      });

      const finalize = (approved: boolean, suffix: string) => {
        if (settled) return;
        settled = true;
        collector.stop('settled');
        void msg.reactions.removeAll().catch(() => {});
        void msg.edit(prompt + suffix).catch(() => {});
        resolve(approved);
      };

      collector.on('collect', (reaction) => {
        const approved = reaction.emoji.name === '✅';
        finalize(approved, approved ? '\n**→ ✅ 許可されました**' : '\n**→ ❌ 拒否されました**');
      });

      collector.on('end', (collected) => {
        if (settled) return;
        if (collected.size === 0) {
          finalize(false, '\n**→ ⏰ タイムアウト（拒否扱い）**');
        }
      });
    });
  }

  async requestUserInput(question: string, choices?: string[], allowFreeform?: boolean, mode?: 'approval') {
    const { answer, wasFreeform } = await askDiscordQuestion(this.client, {
      channelId: this.channelId, requesterId: this.requesterId, mode,
    }, { question, options: choices?.map(label => ({ label })), allowFreeform });
    return { answer, wasFreeform };
  }
}
