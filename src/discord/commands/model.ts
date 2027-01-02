import { SlashCommandBuilder, type ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import { effortChoices, reasoningEfforts, resolveEffort } from '../../core/reasoning.js';
import type { Commands } from './types.js';
import { changeSession } from './session.js';
import { discordChunks, listPages, replyPrivatePages } from '../pages.js';
import type { Agent } from '../../core/bot.js';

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
    await replyPrivatePages(interaction, await modelList(ctx));
  } else if (sub === 'get') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const agent = await ctx.agent(interaction);
    await interaction.editReply({ content: currentModel(ctx.providerType, agent) });
  } else if (sub === 'set') {
    const modelId = interaction.options.getString('model_id')?.trim();
    const requested = interaction.options.getString('effort');
    await changeSession(ctx, interaction, target =>
      setSessionModel(ctx.providerType, () => ctx.agent(interaction), target, modelId, requested));
  }
}

export function currentModel(provider: string, agent: Agent) {
  const effort = resolveEffort(provider, agent.reasoningEffort);
  const current = effort ? ` (reasoning: ${effort})` : '';
  return `Current model: \`${agent.model || 'default'}\`${current}`;
}

export async function setSessionModel(provider: string, resolve: () => Promise<Agent>, target: string,
  modelId?: string, requested?: string | null, signal?: AbortSignal) {
  const effort = reasoningEfforts.find(level => level === requested) ?? '';
  if (requested && (!effort || !effortChoices(provider).includes(effort))) {
    return 'このプロバイダーは指定された推論レベルに対応していません。設定は変更していません。';
  }
  if (!modelId && !effort) return '`model_id` または `effort` を指定してください。推論レベルだけなら `/model set effort:high` のように使えます。';
  const agent = await resolve();
  signal?.throwIfAborted();
  await agent.setModel(modelId || agent.model, effort);
  if (!modelId) return '✅ ' + target + 'の推論レベルを `' + effort + '` に変更しました。モデルはそのままです。';
  const effortNote = effort ? '（推論レベル ' + effort + '）' : '';
  return '✅ ' + target + 'のモデルを `' + modelId + '` に変更しました。' + effortNote;
}

function buildModelTable(
  models: Array<Record<string, string>>,
  columns: Array<{ key: string; header: string }>,
) {
  // Bound padding, never the original field. A long provider-supplied
  // name must not expand the header and every other row beyond one page.
  const widths = columns.map(col => models.reduce((width, m) =>
    Math.max(width, Math.min(100, (m[col.key] ?? '').length)), col.header.length));
  const pad = (text: string, width: number) => text.padEnd(width);
  const header = columns.map((col, i) => pad(col.header, widths[i])).join('  ');
  const divider = widths.map(w => '─'.repeat(w)).join('  ');
  const lines = models.map(m =>
    columns.map((col, i) => pad(m[col.key] ?? '', widths[i])).join('  '),
  );
  return { header: header + '\n' + divider, lines };
}

async function modelList(ctx: Commands) {
  try {
    const { models, columns, footnote } = await ctx.models();
    if (models.length === 0) {
      return [`**Current provider:** ${ctx.providerType}\n(No models reported)`];
    }
    const table = buildModelTable(models, columns);
    const prefix = `**Available models (${models.length}):**\n\`\`\`\n${table.header}\n`;
    return listPages(prefix, table.lines, '\n```', footnote);
  } catch (err) {
    return discordChunks(`❌ Failed to list models: ${(err as Error).message}`);
  }
}
