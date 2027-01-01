import { type Channel, type Client, ChannelType, PermissionFlagsBits, TextChannel, ThreadChannel, VoiceChannel } from 'discord.js';

export const chatChannelTypes = [
  ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.AnnouncementThread,
  ChannelType.PublicThread, ChannelType.PrivateThread,
] as const;

// Normal voice channels have an associated chat. Keep stages and DMs out.
export function isChatChannel(channel: Channel | null) {
  return channel instanceof TextChannel || channel instanceof ThreadChannel || channel instanceof VoiceChannel;
}

export async function validateScheduleTarget(client: Client, channelId: string, guildId?: string) {
  const channel = /^\d{1,20}$/.test(channelId)
    ? await client.channels.fetch(channelId, { force: true }).catch(() => null) : null;
  if (!isChatChannel(channel) || (guildId !== undefined && guildId !== channel.guildId)) {
    throw new Error('投稿先のテキストチャンネル、スレッド、ボイスチャンネルを確認してください。');
  }
  const permissions = client.user && channel.permissionsFor(client.user);
  if (!permissions?.has(PermissionFlagsBits.ViewChannel) ||
      !(channel instanceof ThreadChannel ? channel.sendable : permissions.has(PermissionFlagsBits.SendMessages))) {
    throw new Error('投稿先で Bot がメッセージを送信できるか確認してください。');
  }
}

export async function getDiscordChannels(client: Client, serverId: string) {
  const guild = await client.guilds.fetch(serverId);
  const channels = await guild.channels.fetch();
  return Array.from(channels.values())
    .filter(channel => channel !== null)
    .map(({ id, name, type }) => ({ id, name, type }));
}
