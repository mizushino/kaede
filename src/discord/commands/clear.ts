import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { Commands } from './types.js';

export const command = new SlashCommandBuilder()
  .setName('clear')
  .setDescription('Clear the current AI session');

export async function run(ctx: Commands, interaction: ChatInputCommandInteraction) {
  await interaction.deferReply();
  await ctx.clear(interaction);
  await interaction.editReply('🔄 Session cleared');
}
