import { type Client, TextChannel, ThreadChannel, AttachmentBuilder } from 'discord.js';
import path from 'node:path';
import { z } from 'zod';
import { enqueueDeferredReply, readPendingQueueSnapshot } from '../core/queue_state.js';
import { logger } from '../core/logger.js';
import { attachmentBytes } from '../security/attachments.js';

const SendMessageSchema = z.object({
  channelId: z.string(),
  content: z.string().optional(),
  messageId: z.string().optional(),
  imagePath: z.string().optional(),
}).refine(data => data.content || data.imagePath, {
  message: 'Either content or imagePath must be provided',
});

const GetMessagesSchema = z.object({
  channelId: z.string(),
  limit: z.number().min(1).max(100).default(10),
});

const GetChannelsSchema = z.object({
  serverId: z.string(),
});

export class DiscordTools {
  constructor(private readonly discord: Client) {}

  async sendMessage(args: unknown, sessionKey: string) {
    const parsed = SendMessageSchema.parse(args);
    const pending = sessionKey ? await readPendingQueueSnapshot(sessionKey) : { pendingCount: 0, messages: [] };
    if (pending.pendingCount > 0) {
      if (sessionKey) {
        try {
          await enqueueDeferredReply(sessionKey, {
            id: `deferred-${Date.now()}`,
            channelId: parsed.channelId,
            ...(parsed.content ? { content: parsed.content } : {}),
            ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
            ...(parsed.imagePath ? { imagePath: parsed.imagePath } : {}),
            createdAt: new Date().toISOString(),
          });
        } catch (err) {
          logger.error(`[mcp] Failed to persist deferred reply for ${sessionKey}:`, err);
        }
      }

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            queued: true,
            reason: 'new_messages_waiting',
            pendingCount: pending.pendingCount,
            messages: pending.messages,
          }, null, 2),
        }],
      };
    }

    const channel = await this.discord.channels.fetch(parsed.channelId);
    if (!(channel instanceof TextChannel || channel instanceof ThreadChannel)) {
      throw new Error('Channel not found or not a text channel');
    }

    const options: { content?: string; files?: AttachmentBuilder[] } = {};
    if (parsed.content) options.content = parsed.content;
    if (parsed.imagePath) {
      options.files = [new AttachmentBuilder(await attachmentBytes(parsed.imagePath), { name: path.basename(parsed.imagePath) })];
    }

    const sent = parsed.messageId
      ? await (await channel.messages.fetch(parsed.messageId)).reply(options)
      : await channel.send(options);

    return {
      content: [{ type: 'text' as const, text: `Message sent successfully. Message ID: ${sent.id}` }],
    };
  }

  async getMessages(args: unknown) {
    const parsed = GetMessagesSchema.parse(args);
    const channel = await this.discord.channels.fetch(parsed.channelId);
    if (!(channel instanceof TextChannel || channel instanceof ThreadChannel)) {
      throw new Error('Channel not found or not a text channel');
    }

    const messages = await channel.messages.fetch({ limit: parsed.limit });
    const data = Array.from(messages.values()).map(message => ({
      id: message.id,
      author: {
        id: message.author.id,
        username: message.author.username,
        bot: message.author.bot,
      },
      content: message.content,
      timestamp: message.createdAt.toISOString(),
      attachments: message.attachments.map(attachment => ({
        name: attachment.name,
        url: attachment.url,
        size: attachment.size,
      })),
    }));

    return {
      content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    };
  }

  async getChannels(args: unknown) {
    const parsed = GetChannelsSchema.parse(args);
    const guild = await this.discord.guilds.fetch(parsed.serverId);
    const channels = await guild.channels.fetch();
    const data = Array.from(channels.values())
      .filter(channel => channel !== null)
      .map(channel => ({
        id: channel.id,
        name: channel.name,
        type: channel.type,
      }));

    return {
      content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    };
  }
}
