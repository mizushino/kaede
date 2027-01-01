import { SlashCommandBuilder, type ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import type { Commands } from './types.js';

export const command = new SlashCommandBuilder()
  .setName('stats')
  .setDescription('Show request usage statistics')
  .addIntegerOption(opt =>
    opt.setName('days')
      .setDescription('今日を含む集計日数（日本時間、既定は7日）')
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
  const modelTotals: Record<string, number> = Object.create(null);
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
  const watch = `👀 Watch: \`${watchMode}\``;
  const warning = ctx.counter.storageIssue === 'read'
    ? '\n⚠️ 統計を読み込めず保存を停止しています。今回の起動後の集計だけを表示します。'
    : ctx.counter.storageIssue === 'write' ? '\n⚠️ 統計の保存に失敗しました。未保存の集計を含みます。' : '';
  const total = `## 📋 ${days}-Day Total (JST)\n${totalReq} req (↓${totalRecv} ↑${totalSent})`;
  const content = `## 📊 Request Statistics${warning}\n🤖 Model: ${modelLabel}\n${watch}\n\n` +
    `## 📆 Last ${days} Day${days === 1 ? '' : 's'} (JST, ↓recv ↑sent)\n${dailyLines}\n\n${total} [${modelSummary}]`;
  await interaction.editReply(content.length <= 2000 ? { content } : {
    content: `${total}\n${watch}${warning}\n日別・モデル別の内訳は添付ファイルにあります。`,
    files: [{ attachment: Buffer.from(content), name: 'stats.txt' }],
  });
}
