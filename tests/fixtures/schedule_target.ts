import { ChannelType, PermissionFlagsBits, TextChannel, ThreadChannel, VoiceChannel } from 'discord.js';

export function scheduleTarget(guildId = '3', type = ChannelType.GuildText, writable = true) {
  const prototype = type === ChannelType.GuildVoice ? VoiceChannel.prototype
    : type === ChannelType.PublicThread ? ThreadChannel.prototype
    : type === ChannelType.GuildText ? TextChannel.prototype : null;
  return Object.create(prototype, {
    guildId: { value: guildId },
    type: { value: type },
    sendable: { value: writable },
    permissionsFor: { value: () => ({ has: (permission: bigint) => permission === PermissionFlagsBits.ViewChannel || writable }) },
  });
}
