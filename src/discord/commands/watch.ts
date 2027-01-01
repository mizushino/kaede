import { SlashCommandBuilder, type ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import type { Commands } from './types.js';
import { messageLimit } from '../pages.js';
import { replyWithResult } from './result.js';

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
  let changed: boolean;
  try {
    const keywords = sub === 'keyword' ? interaction.options.getString('keywords') : undefined;
    changed = ctx.responseFilter.update(channelId, sub, keywords);
  } catch {
    await interaction.editReply({ content: '❌ 応答設定を保存できませんでした。watch.json と保存先の権限を確認してください。' });
    return;
  }

  if (sub === 'reset') {
    const current = ctx.responseFilter.getEffectiveMode(channelId);
    await replyWithResult(interaction, changed
      ? `✅ Reset this channel. Current: \`${current}\``
      : `ℹ️ This channel is already using the default. Current: \`${current}\``);
  } else if (sub === 'keyword') {
    const effectiveKeywords = ctx.responseFilter.getEffectiveKeywords(channelId);
    const warning = effectiveKeywords.length === 0
      ? '\n⚠️ No keywords are configured. Non-mention messages will be ignored.'
      : '';
    const keywordsLine = effectiveKeywords.length > 0
      ? `\nKeywords: \`${effectiveKeywords.join(', ')}\``
      : '';
    const content = `✅ Current: \`keyword\`${keywordsLine}${warning}`;
    if (content.length <= messageLimit) await replyWithResult(interaction, content);
    else await replyWithResult(interaction, `✅ Current: \`keyword\`（キーワード ${effectiveKeywords.length} 件）`, {
      file: { name: 'keywords.txt', attachment: Buffer.from(effectiveKeywords.join(', ')) },
    });
  } else {
    await replyWithResult(interaction, `✅ Current: \`${sub}\``);
  }
}
