import { requestSwitch, SWITCH_EXIT } from '../../cli/supervisor.js';
import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { Commands } from './types.js';
import { replyWithResult } from './result.js';

export const command = new SlashCommandBuilder()
  .setName('restart')
  .setDescription('Restart the bot process, optionally switching the bot')
  .addStringOption(opt =>
    opt.setName('env')
      .setDescription('Bot ID to switch to. Omit to restart the current bot.')
      .setRequired(false)
      .setAutocomplete(true));

export function choices(): string[] {
  return JSON.parse(process.env.KAEDE_BOT_LIST || '[]');
}

export async function run(ctx: Commands, interaction: ChatInputCommandInteraction) {
  const name = interaction.options.getString('env')?.trim();
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (name) {
    if (!process.env.pm_id || !choices().includes(name)) {
      await interaction.editReply('PM2 の起動設定と対象ボット名を確認してください。');
      return;
    }
  }
  ctx.counter.flush();
  const exitCode = process.env.pm_id ? SWITCH_EXIT : 0;
  // Writing the supervisor's one-shot request commits us to exiting, even
  // when Discord never acknowledges the notification.
  if (exitCode === SWITCH_EXIT) requestSwitch(name || process.env.AGENT!, interaction.user.id);
  setTimeout(() => process.exit(exitCode), 1000);
  await replyWithResult(interaction, '再起動します。');
}
