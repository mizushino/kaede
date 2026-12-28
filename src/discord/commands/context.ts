import { SlashCommandBuilder, type ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import type { Commands } from './types.js';

export const command = new SlashCommandBuilder()
  .setName('context')
  .setDescription('Show current context window usage');

export async function run(ctx: Commands, interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const agent = ctx.current(interaction);
  if (!agent) {
    await interaction.editReply({ content: '🧠 No active session yet. Send a message first.' });
    return;
  }
  const usage = await agent.getContextUsage();
  if (!usage) {
    await interaction.editReply({
      content: '🧠 Context usage is unavailable yet. Send a message first to start a session.',
    });
    return;
  }
  const fmt = (n: number) => n.toLocaleString('en-US');
  const pct = usage.percentage.toFixed(1);
  const remaining = Math.max(0, usage.maxTokens - usage.totalTokens);
  const barLen = 20;
  const filled = Math.min(barLen, Math.round((usage.percentage / 100) * barLen));
  const bar = '█'.repeat(filled) + '░'.repeat(barLen - filled);
  const topCategories = [...usage.categories]
    .filter(c => c.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 8)
    .map(c => `  • ${c.name}: ${fmt(c.tokens)}`)
    .join('\n') || '  (no breakdown)';
  const modelLine = usage.model ? `\n🤖 Model: \`${usage.model}\`` : '';
  await interaction.editReply({
    content:
      `🧠 **Context Usage**\n` +
      `\`${bar}\` ${pct}%\n` +
      `Used: **${fmt(usage.totalTokens)}** / ${fmt(usage.maxTokens)} tokens (remaining: ${fmt(remaining)})${modelLine}\n\n` +
      `**Breakdown**\n${topCategories}`,
  });
}
