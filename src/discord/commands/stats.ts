import { SlashCommandBuilder, type ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import type { Commands } from './types.js';

export const command = new SlashCommandBuilder()
  .setName('stats')
  .setDescription('Show request usage statistics')
  .addIntegerOption(opt =>
    opt.setName('days')
      .setDescription('Number of days to show (default: 7)')
      .setRequired(false)
      .setMinValue(1)
      .setMaxValue(90));

export async function run(ctx: Commands, interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const days = interaction.options.getInteger('days') ?? 7;
  // Daily stats (last N days)
  const daily = ctx.counter.getDailyStats(days);
  const maxDaily = Math.max(...daily.map(d => d.requests), 1);
  const dailyLines = daily.length > 0
    ? daily.map(d => {
        const bar = '█'.repeat(Math.ceil(d.requests / maxDaily * 12));
        const label = d.date.slice(5); // MM-DD
        const modelDetail = Object.entries(d.models)
          .map(([m, c]) => `${m}(${c})`)
          .join(' ');
        return `  \`${label}\` ${bar} ${d.requests} req (↓${d.recv} ↑${d.sent}) [${modelDetail}]`;
      }).join('\n')
    : '  (No data)';

  // Totals over the same window
  const totalReq = daily.reduce((s, d) => s + d.requests, 0);
  const totalRecv = daily.reduce((s, d) => s + d.recv, 0);
  const totalSent = daily.reduce((s, d) => s + d.sent, 0);
  const modelTotals: Record<string, number> = {};
  for (const d of daily) {
    for (const [m, c] of Object.entries(d.models)) {
      modelTotals[m] = (modelTotals[m] || 0) + c;
    }
  }
  const modelSummary = Object.entries(modelTotals)
    .map(([m, c]) => `${m}(${c})`)
    .join(' ') || 'none';

  const watchMode = ctx.responseFilter.getEffectiveMode(interaction.channelId);
  const modelLabel = ctx.model ? `\`${ctx.providerType}\` / \`${ctx.model}\`` : `\`${ctx.providerType}\``;
  await interaction.editReply({
    content:
      `## 📊 Request Statistics\n` +
      `🤖 Model: ${modelLabel}\n` +
      `👀 Watch: \`${watchMode}\`\n\n` +
      `## 📆 Last ${days} Day${days === 1 ? '' : 's'} (↓recv ↑sent)\n${dailyLines}\n\n` +
      `## 📋 ${days}-Day Total\n${totalReq} req (↓${totalRecv} ↑${totalSent}) [${modelSummary}]`,
  });
}
