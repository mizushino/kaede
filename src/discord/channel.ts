import { type Channel, TextChannel, ThreadChannel, VoiceChannel } from 'discord.js';

// Normal voice channels have an associated chat. Keep stages and DMs out.
export function isChatChannel(channel: Channel | null) {
  return channel instanceof TextChannel || channel instanceof ThreadChannel || channel instanceof VoiceChannel;
}
