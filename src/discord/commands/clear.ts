import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { Commands } from './types.js';
import { changeSession } from './session.js';

export const command = new SlashCommandBuilder()
  .setName('clear')
  .setDescription('会話履歴をリセットします。共有分には管理権限が必要です。global ではこの Bot で global を使う全サーバーの共有履歴が消えます。');

export async function run(ctx: Commands, interaction: ChatInputCommandInteraction) {
  await changeSession(ctx, interaction, async target => {
    try {
      await ctx.clear(interaction);
      return '🔄 ' + target + 'の会話履歴をリセットしました。';
    } catch {
      return target + 'のリセットを確認できませんでした。履歴が残っている場合があります。時間をおいて再実行してください。';
    }
  });
}
