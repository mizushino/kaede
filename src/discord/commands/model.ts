import { SlashCommandBuilder, type ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import type { Commands } from './types.js';

export const command = new SlashCommandBuilder()
  .setName('model')
  .setDescription('View or switch the AI model')
  .addSubcommand(sub =>
    sub.setName('get').setDescription('Show current model'))
  .addSubcommand(sub =>
    sub.setName('list').setDescription('List available models'))
  .addSubcommand(sub =>
    sub.setName('set')
      .setDescription('Switch to a different model')
      .addStringOption(opt =>
        opt.setName('model_id').setDescription('Model ID').setRequired(true).setAutocomplete(true))
      .addStringOption(opt =>
        opt.setName('effort')
          .setDescription('Reasoning effort level')
          .addChoices(
            { name: 'low', value: 'low' },
            { name: 'medium', value: 'medium' },
            { name: 'high', value: 'high' },
            { name: 'xhigh', value: 'xhigh' },
          )));

export async function run(ctx: Commands, interaction: ChatInputCommandInteraction) {
  const sub = interaction.options.getSubcommand();

  if (sub === 'list') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await interaction.editReply(await modelList(ctx));
  } else if (sub === 'get') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const agent = await ctx.agent(interaction);
    const current = agent.reasoningEffort ? ` (reasoning: ${agent.reasoningEffort})` : '';
    await interaction.editReply({ content: `Current model: \`${agent.model}\`${current}` });
  } else if (sub === 'set') {
    await interaction.deferReply();
    const modelId = interaction.options.getString('model_id', true);
    const effort = (interaction.options.getString('effort') ?? '') as 'low' | 'medium' | 'high' | 'xhigh' | '';
    const agent = await ctx.agent(interaction);
    await agent.setModel(modelId, effort);
    const effortNote = effort ? ` / reasoning: \`${effort}\`` : '';
    await interaction.editReply(`✅ Switched model to \`${modelId}\`${effortNote}`);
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
