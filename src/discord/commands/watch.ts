import { SlashCommandBuilder, type ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import type { Commands } from './types.js';
import { isResponseMode, type ResponseMode } from '../response_filter.js';

export const command = new SlashCommandBuilder()
  .setName('watch')
  .setDescription('Control automatic replies in this channel')
  .addSubcommand(sub => sub.setName('all').setDescription('Reply to all messages in this channel'))
  .addSubcommand(sub => sub.setName('mention').setDescription('Reply only when mentioned'))
  .addSubcommand(sub => sub.setName('off').setDescription('Disable automatic replies'))
  .addSubcommand(sub => sub.setName('reset').setDescription('Reset to default mode'))
  .addSubcommand(sub =>
    sub.setName('keyword').setDescription('Set keyword mode')
      .addStringOption(opt =>
        opt.setName('keywords')
          .setDescription('Comma-separated keywords (omit to keep existing)')
          .setRequired(false)));

export async function run(ctx: Commands, interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const channelId = interaction.channelId;
  const sub = interaction.options.getSubcommand();

  if (sub === 'reset') {
    const removed = ctx.responseFilter.clearOverride(channelId);
    const current = ctx.responseFilter.getDefaultMode();
    await interaction.editReply({
      content: removed
        ? `✅ Reset this channel. Current: \`${current}\``
        : `ℹ️ This channel is already using the default. Current: \`${current}\``,
    });
  } else if (sub === 'keyword') {
    const keywordsRaw = interaction.options.getString('keywords');
    const keywords = keywordsRaw
      ? keywordsRaw.split(',').map(s => s.trim()).filter(Boolean)
      : undefined;
    ctx.responseFilter.setOverride(channelId, 'keyword', keywords);
    const effectiveKeywords = ctx.responseFilter.getEffectiveKeywords(channelId);
    const warning = effectiveKeywords.length === 0
      ? '\n⚠️ No keywords are configured. Non-mention messages will be ignored.'
      : '';
    const keywordsLine = effectiveKeywords.length > 0
      ? `\nKeywords: \`${effectiveKeywords.join(', ')}\``
      : '';
    await interaction.editReply({ content: `✅ Current: \`keyword\`${keywordsLine}${warning}` });
  } else {
    if (!isResponseMode(sub)) {
      await interaction.editReply({ content: `❌ Invalid mode: \`${sub}\`` });
      return;
    }
    ctx.responseFilter.setOverride(channelId, sub as ResponseMode);
    await interaction.editReply({ content: `✅ Current: \`${sub}\`` });
  }
}
