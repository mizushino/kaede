import { SlashCommandBuilder, type ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import { effortChoices, reasoningEfforts, resolveEffort } from '../../core/reasoning.js';
import type { Commands } from './types.js';
import { changeSession } from './session.js';

export const command = new SlashCommandBuilder()
  .setName('model')
  .setDescription('View or switch the AI model')
  .addSubcommand(sub =>
    sub.setName('get').setDescription('Show current model'))
  .addSubcommand(sub =>
    sub.setName('list').setDescription('List available models'))
  .addSubcommand(sub =>
    sub.setName('set')
      .setDescription('モデルまたは推論レベルを変更します。共有セッションの変更には管理権限が必要です。')
      .addStringOption(opt =>
        opt.setName('model_id').setDescription('モデル ID（省略すると現在のモデルを維持）').setAutocomplete(true))
      .addStringOption(opt =>
        opt.setName('effort')
          .setDescription('推論レベル（単独で変更できます）')
          .addChoices(...reasoningEfforts.map(value => ({ name: value, value })))));

export async function run(ctx: Commands, interaction: ChatInputCommandInteraction) {
  const sub = interaction.options.getSubcommand();

  if (sub === 'list') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await interaction.editReply(await modelList(ctx));
  } else if (sub === 'get') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const agent = await ctx.agent(interaction);
    const effort = resolveEffort(ctx.providerType, agent.reasoningEffort);
    const current = effort ? ` (reasoning: ${effort})` : '';
    await interaction.editReply({ content: `Current model: \`${agent.model || 'default'}\`${current}` });
  } else if (sub === 'set') {
    const modelId = interaction.options.getString('model_id')?.trim();
    const requested = interaction.options.getString('effort');
    const effort = reasoningEfforts.find(level => level === requested) ?? '';
    await changeSession(ctx, interaction, async target => {
      if (requested && (!effort || !effortChoices(ctx.providerType).includes(effort))) {
        return 'このプロバイダーは指定された推論レベルに対応していません。設定は変更していません。';
      }
      if (!modelId && !effort) return '`model_id` または `effort` を指定してください。推論レベルだけなら `/model set effort:high` のように使えます。';
      const agent = await ctx.agent(interaction);
      await agent.setModel(modelId || agent.model, effort);
      if (!modelId) return '✅ ' + target + 'の推論レベルを `' + effort + '` に変更しました。モデルはそのままです。';
      const effortNote = effort ? '（推論レベル ' + effort + '）' : '';
      return '✅ ' + target + 'のモデルを `' + modelId + '` に変更しました。' + effortNote;
    });
  }
}

function buildModelTable(
  models: Array<Record<string, string>>,
  columns: Array<{ key: string; header: string }>,
): string {
  const widths = columns.map(col =>
    Math.max(col.header.length, ...models.map(m => (m[col.key] ?? '').length)),
  );
  const pad = (text: string, width: number) => text.padEnd(width);
  const header = columns.map((col, i) => pad(col.header, widths[i])).join('  ');
  const divider = widths.map(w => '─'.repeat(w)).join('  ');
  const lines = models.map(m =>
    columns.map((col, i) => pad(m[col.key] ?? '', widths[i])).join('  '),
  );
  return `\`\`\`\n${header}\n${divider}\n${lines.join('\n')}\n\`\`\``;
}

async function modelList(ctx: Commands): Promise<string> {
  try {
    const { models, columns, footnote } = await ctx.models();
    if (models.length === 0) {
      return `**Current provider:** ${ctx.providerType}\n(No models reported)`;
    }
    const table = buildModelTable(models, columns);
    const body = `**Available models (${models.length}):**\n${table}`;
    return footnote ? `${body}\n${footnote}` : body;
  } catch (err) {
    return `❌ Failed to list models: ${(err as Error).message}`;
  }
}
