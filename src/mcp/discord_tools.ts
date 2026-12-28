import { type Client, TextChannel, ThreadChannel } from 'discord.js';
import { z } from 'zod';
import { activeRequest, deferReplyIfPending } from '../core/queue_state.js';
import { sendDiscordMessage } from '../discord/delivery.js';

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
    const request = activeRequest(sessionKey);
    if (sessionKey && !request) throw new Error('No active Discord turn');
    let sent;
    try {
      const parsed = SendMessageSchema.parse(args);
      const deferred = request && deferReplyIfPending(request, parsed);
      if (deferred) {
        return { content: [{ type: 'text' as const, text: JSON.stringify(deferred) }] };
      }
      sent = await sendDiscordMessage(this.discord, parsed, request);
    } catch (error) {
      if (request) request.sendFailed = true;
      throw error;
    }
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
