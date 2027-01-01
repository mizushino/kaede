import type { Client } from 'discord.js';
import { activeRequest } from '../core/queue_state.js';
import { sendReply } from '../core/tool_actions.js';
import { toolInputs } from '../core/tool_contract.js';
import { getDiscordChannels } from '../discord/channel.js';
import { sendDiscordMessage } from '../discord/delivery.js';
import { getDiscordHistory } from '../discord/history.js';

export class DiscordTools {
  constructor(private readonly discord: Client) {}

  async sendMessage(args: unknown, sessionKey: string) {
    const request = activeRequest(sessionKey);
    const sent = await sendReply(args, sessionKey ? request : 'standalone',
      reply => sendDiscordMessage(this.discord, reply, request));
    return { content: [{ type: 'text' as const, text: JSON.stringify(sent) }] };
  }

  async getMessages(args: unknown) {
    const { channelId, limit } = toolInputs.get_messages.parse(args);
    const history = await getDiscordHistory(this.discord, channelId, limit);
    const data = history.map(({ info, bot, attachments }) => ({
      ...info,
      author: { id: info.userId, username: info.username, bot },
      attachments: attachments.map(attachment => ({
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
    const { serverId } = toolInputs.get_channels.parse(args);
    const data = await getDiscordChannels(this.discord, serverId);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  }
}
