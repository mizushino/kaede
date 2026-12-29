import { type Client, MessageType } from 'discord.js';
import { isChatChannel } from './channel.js';
import type { MessageInfo } from '../core/messenger.js';

export async function getDiscordHistory(client: Client, channelId: string, limit: number) {
  const channel = await client.channels.fetch(channelId);
  if (!isChatChannel(channel)) {
    throw new Error('Channel not found or not a text channel');
  }

  const messages = await channel.messages.fetch({ limit });
  return Array.from(messages.values(), message => {
    const { id, author } = message;
    const info: MessageInfo = {
      id, channelId, messageId: id,
      author: author.username, username: author.username, userId: author.id,
      isSelf: !message.webhookId && author.id === client.user?.id,
      replyToMessageId: message.type === MessageType.Reply ? message.reference?.messageId : undefined,
      content: message.content,
      timestamp: message.createdAt.toISOString(),
    };
    return { info, bot: author.bot, attachments: message.attachments };
  });
}
