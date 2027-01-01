import { type Channel, type Client, TextChannel, ThreadChannel, VoiceChannel } from 'discord.js';

// Normal voice channels have an associated chat. Keep stages and DMs out.
export function isChatChannel(channel: Channel | null) {
  return channel instanceof TextChannel || channel instanceof ThreadChannel || channel instanceof VoiceChannel;
}

export async function getDiscordChannels(client: Client, serverId: string) {
  const guild = await client.guilds.fetch(serverId);
  const channels = await guild.channels.fetch();
  return Array.from(channels.values())
    .filter(channel => channel !== null)
    .map(({ id, name, type }) => ({ id, name, type }));
}
