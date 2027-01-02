import { InteractionContextType, MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { isAdmin } from '../../security/admin.js';
import type { Commands } from './types.js';
import { replyWithResult } from './result.js';

export const command = new SlashCommandBuilder()
  .setName('scope')
  .setContexts(InteractionContextType.Guild)
  .setDescription('このサーバーでの会話履歴の共有範囲を確認します。Bot 管理者は変更もできます。')
  .addStringOption(o => o.setName('mode').setDescription('新しい共有範囲（省略すると現在の設定を表示）')
    .addChoices(
      { name: 'server（サーバー全体。非公開チャンネルと通話も含む）', value: 'server' },
      { name: 'channel（チャンネル・スレッドごと）', value: 'channel' },
      { name: 'global（同じ Bot で global を使うサーバー間で非公開チャンネル・通話の履歴も共有）', value: 'global' },
      { name: 'default（この Bot の既定の設定に戻す）', value: 'default' },
    ));

export async function run(ctx: Commands, i: ChatInputCommandInteraction) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  if (!i.guildId) {
    await i.editReply('このコマンドはサーバー内で使ってください。');
    return;
  }

  const mode = i.options.getString('mode');
  if (mode !== null) {
    if (!isAdmin(i.user.id)) {
      await i.editReply('会話履歴の共有範囲を変更するには Bot 管理者の権限が必要です。');
      return;
    }
    if (mode !== 'server' && mode !== 'channel' && mode !== 'global' && mode !== 'default') {
      await i.editReply('共有範囲は server、channel、global、default から選んでください。');
      return;
    }
    try {
      ctx.setSessionScope(i.guildId, mode === 'default' ? undefined : mode);
    } catch {
      await i.editReply('共有範囲を保存できませんでした。session-scopes.json と保存先の権限を確認してください。');
      return;
    }
  }

  const reset = mode === 'default' ? 'この Bot の既定の設定に戻しました。\n' : '';
  await replyWithResult(i, reset + describeScope(ctx.sessionScope(i)));
}

export function describeScope(scope: ReturnType<Commands['sessionScope']>) {
  const lines = [];
  if (scope === 'global') {
    lines.push('現在はこの Bot で global を使うサーバー同士で会話履歴を共有しています。DM は共有しません。');
    lines.push('非公開チャンネルや通話での会話も、別のサーバーでの返信や通話中の音声に含まれることがあります。');
    lines.push('global の全参加サーバーで、`/clear` は共有履歴を消去し、`/model set` はモデル設定を変更します。');
  } else if (scope === 'server') {
    lines.push('現在はサーバー全体で会話履歴を共有しています（server）。');
    lines.push('非公開チャンネルでの会話も、別のチャンネルでの返信や通話中の音声に含まれることがあります。');
  } else {
    lines.push('現在はチャンネル・スレッドごとに会話履歴を共有しています（channel）。');
  }
  lines.push('設定は次の投稿や発話から適用されます。切り替えても履歴は移動しません。元の範囲に残り、その範囲に戻すと続きから再開します。');
  return lines.join('\n');
}
