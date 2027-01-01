import { SlashCommandBuilder, type ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import type { Commands } from './types.js';
import { listPages, replyPrivatePages } from '../pages.js';

export const command = new SlashCommandBuilder()
  .setName('function')
  .setDescription('Manage custom functions')
  .addSubcommand(sub =>
    sub.setName('list').setDescription('List all installed functions'))
  .addSubcommand(sub =>
    sub.setName('info')
      .setDescription('Show function source code')
      .addStringOption(opt =>
        opt.setName('name').setDescription('Function filename (e.g. weather.ts)').setRequired(true).setAutocomplete(true)))
  .addSubcommand(sub =>
    sub.setName('delete')
      .setDescription('Delete a function')
      .addStringOption(opt =>
        opt.setName('name').setDescription('Function filename (e.g. weather.ts)').setRequired(true).setAutocomplete(true)));

export async function run(ctx: Commands, interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const sub = interaction.options.getSubcommand();

  if (sub === 'list') {
    const files = await ctx.functions.list();
    if (files.length === 0) {
      await replyPrivatePages(interaction, ['📦 **Functions**\n\nNo functions installed.']);
    } else {
      const lines = files.map(f =>
        `\`${f.file}\` — **${f.name || 'unnamed'}**\n　${f.description || '(no description)'}`
      );
      await replyPrivatePages(interaction, listPages(`📦 **Functions (${files.length})**\n\n`, lines));
    }
  } else if (sub === 'info') {
    const name = interaction.options.getString('name', true);
    const filename = await ctx.functions.resolve(name);
    if (!filename) {
      await interaction.editReply({ content: `❌ Function \`${name}\` not found` });
    } else {
      try {
        const content = await ctx.functions.read(filename);
        const truncated = content.length > 1800 ? content.slice(0, 1800) + '\n... (truncated)' : content;
        await interaction.editReply({ content: `📄 **${filename}**\n\`\`\`ts\n${truncated}\n\`\`\`` });
      } catch {
        await interaction.editReply({ content: `❌ Function \`${name}\` not found` });
      }
    }
  } else if (sub === 'delete') {
    const name = interaction.options.getString('name', true);
    const filename = await ctx.functions.resolve(name);
    if (!filename) {
      await interaction.editReply({ content: `❌ Function \`${name}\` not found` });
    } else {
      try {
        await ctx.functions.delete(filename);
        await interaction.editReply({ content: `✅ Deleted function \`${filename}\`` });
      } catch {
        await interaction.editReply({ content: `❌ Failed to delete \`${filename}\`` });
      }
    }
  }
}
