import type { ChatInputCommandInteraction } from 'discord.js';
import { logger } from '../../core/logger.js';

// The action is already complete. Only retry editing the same deferred reply.
// Propagating a delivery error would make the dispatcher report a failed action.
export async function replyWithResult(interaction: ChatInputCommandInteraction, content: string) {
  const reply = { content, allowedMentions: { parse: [] } };
  try {
    await interaction.editReply(reply);
  } catch {
    try {
      await interaction.editReply(reply);
    } catch {
      logger.warn('[BOT] Could not deliver command result', interaction.commandName);
    }
  }
}
