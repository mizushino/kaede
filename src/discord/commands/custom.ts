import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import type { Commands } from './types.js';
import { logger } from '../../core/logger.js';
import type { ReasoningEffort } from '../../providers/provider.js';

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
    id: interaction.id,
    channelId: interaction.channelId,
    author: interaction.user.username,
    content: fullPrompt,
  };

  // Temporarily switch model if prompt specifies one
  let prevModel: string | undefined;
  let prevEffort: ReasoningEffort | '' | undefined;
  if (prompt.model) {
    try {
      prevModel = agent.model;
      prevEffort = agent.reasoningEffort ?? undefined;
      await agent.setModel(prompt.model);
    } catch (err) {
      logger.error(`[BOT] Failed to switch model for prompt ${prompt.name}:`, err);
      await interaction.editReply(`❌ モデル \`${prompt.model}\` への切り替えに失敗しました`);
      return;
    }
  }

  // Fire-and-forget: agent responds via send_message tool.
  // Do NOT await processMessage — it blocks until the session ends (30+ min).
  const restoreModel = prevModel;
  agent.processMessage(incoming, [], [])
    .catch(err => {
      logger.error(`[BOT] Prompt execution error (${prompt.name}):`, err);
    })
    .finally(async () => {
      if (restoreModel !== undefined) {
        await agent.setModel(restoreModel, prevEffort).catch(() => {});
      }
    });
  const modelNote = prompt.model ? ` (モデル: \`${prompt.model}\`)` : '';
  await interaction.editReply(`✅ プロンプト \`${prompt.name}\` を実行しました${modelNote}`);
}
