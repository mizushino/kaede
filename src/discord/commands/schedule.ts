import { SlashCommandBuilder, type ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import type { Commands } from './types.js';
import { chatChannelTypes, validateScheduleTarget } from '../channel.js';
import { listPages, replyPrivatePages } from '../pages.js';
import { replyWithResult } from './result.js';

export const command = new SlashCommandBuilder()
  .setName('schedule')
  .setDescription('Manage scheduled tasks')
  .addSubcommand(sub =>
    sub.setName('add')
      .setDescription('Add a scheduled task')
      .addStringOption(opt =>
        opt.setName('cron').setDescription('Cron expression (e.g. "0 9 * * *")').setRequired(true))
      .addChannelOption(opt =>
        opt.setName('channel').setDescription('Target channel').addChannelTypes(...chatChannelTypes).setRequired(true))
      .addStringOption(opt =>
        opt.setName('prompt').setDescription('Message to send when triggered').setRequired(true))
      .addStringOption(opt =>
        opt.setName('description').setDescription('Description of this schedule').setRequired(false)))
  .addSubcommand(sub =>
    sub.setName('list').setDescription('List all scheduled tasks'))
  .addSubcommand(sub =>
    sub.setName('remove')
      .setDescription('Remove a scheduled task')
      .addStringOption(opt =>
        opt.setName('id').setDescription('Schedule ID').setRequired(true).setAutocomplete(true)));

export async function run(ctx: Commands, interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!ctx.scheduler) {
    await interaction.editReply('定期タスクの管理を利用できません。');
    return;
  }
  const sub = interaction.options.getSubcommand();

  if (sub === 'add') {
    const cronExpr = interaction.options.getString('cron', true);
    const channel = interaction.options.getChannel('channel', true);
    const promptText = interaction.options.getString('prompt', true);
    const description = interaction.options.getString('description') || undefined;

    let entry;
    try {
      await validateScheduleTarget(interaction.client, channel.id, interaction.guildId ?? undefined);
      entry = ctx.scheduler.add({
        cron: cronExpr,
        channelId: channel.id,
        guildId: interaction.guildId ?? undefined,
        prompt: promptText,
        description,
      });
    } catch (err) {
      await interaction.editReply({ content: `❌ ${(err as Error).message}` });
      return;
    }
    await replyWithResult(interaction, `✅ Schedule added: \`${entry.id}\`\nCron: \`${entry.cron}\` → <#${entry.channelId}>\nPrompt: ${entry.prompt.slice(0, 100)}`);
  } else if (sub === 'list') {
    const entries = ctx.scheduler.list();
    if (entries.length === 0) {
      await replyPrivatePages(interaction, ['📋 No scheduled tasks']);
    } else {
      const lines = entries.map(e =>
        `${e.enabled ? '✅' : '⏸️'} \`${e.id}\` — \`${e.cron}\` → <#${e.channelId}>\n　${e.description || e.prompt.slice(0, 60)}`
      );
      await replyPrivatePages(interaction, listPages(`📋 **Scheduled Tasks (${entries.length})**\n\n`, lines));
    }
  } else if (sub === 'remove') {
    const id = interaction.options.getString('id', true);
    const removed = ctx.scheduler.remove(id);
    await replyWithResult(interaction, removed ? `✅ Removed schedule \`${id}\`` : `❌ Schedule \`${id}\` not found`);
  }
}
