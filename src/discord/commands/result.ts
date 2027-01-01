import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import { logger } from '../../core/logger.js';

// The action is already complete. Retry only the original interaction response,
// never the operation. Immediate voice controls (especially leave) must take
// effect even when Discord is slow to acknowledge the command.
export async function replyWithResult(
  interaction: ChatInputCommandInteraction, content: string,
  options: { immediatePrivate?: boolean; file?: { name: string; attachment: Buffer } } = {},
) {
  const reply = { content, allowedMentions: { parse: [] } };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (options.immediatePrivate && !interaction.replied) {
        await interaction.reply({ ...reply, flags: MessageFlags.Ephemeral });
      } else if (options.file && attempt === 0) {
        // A channel can allow the summary but reject an attachment.
        await interaction.editReply({ ...reply, files: [options.file] });
      } else await interaction.editReply(reply);
      return;
    } catch { /* Delivery failure must not become an operation failure. */ }
  }
  logger.warn('[BOT] Could not deliver command result', interaction.commandName);
}
