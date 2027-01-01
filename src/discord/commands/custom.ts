import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import type { Commands } from './types.js';
import { replyWithResult } from './result.js';
import { logger } from '../../core/logger.js';

export async function run(ctx: Commands, interaction: ChatInputCommandInteraction) {
  const prompt = ctx.promptLoader.getPrompt(interaction.commandName);
  if (!prompt) {
    await interaction.reply({ content: 'このコマンドは現在利用できません。', flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.deferReply();

  // Get optional arguments
  const args = interaction.options.getString('args') || '';

  // Construct the full prompt
  let fullPrompt = prompt.content;
  if (args) {
    fullPrompt = `${fullPrompt}\n\nAdditional context: ${args}`;
  }

  // Send to agent
  const agent = await ctx.agent(interaction);
  const incoming = {
    kind: 'command' as const,
    requesterId: interaction.user.id,
    model: prompt.model,
    id: interaction.id,
    channelId: interaction.channelId,
    author: interaction.user.username,
    content: fullPrompt,
  };

  void agent.processMessage(incoming, [], []).catch(err => {
    logger.error('[BOT] Prompt execution error', err);
  });
  const modelNote = prompt.model ? ` (モデル: \`${prompt.model}\`)` : '';
  await replyWithResult(interaction, `✅ プロンプト \`${prompt.name}\` を受け付けました${modelNote}`);
}
