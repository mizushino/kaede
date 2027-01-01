import { MessageFlags, PermissionFlagsBits, type ChatInputCommandInteraction, type AutocompleteInteraction } from 'discord.js';
import { canManageChannel, isAdmin } from '../../security/admin.js';
import type { Commands } from './types.js';
import { replyWithResult } from './result.js';

const targets = {
  personal: 'あなたの個人セッション',
  channel: 'このチャンネルの共有セッション',
  server: 'このサーバー全体の共有セッション',
  global: 'この Bot で global を使う全サーバーの共有セッション',
};

export function canChangeSession(scope: keyof typeof targets, i: ChatInputCommandInteraction | AutocompleteInteraction) {
  if (scope === 'personal') return true;
  if (scope === 'channel') return canManageChannel(i.user.id, !!i.memberPermissions?.has(PermissionFlagsBits.ManageChannels));
  return isAdmin(i.user.id);
}

export async function changeSession(ctx: Commands, i: ChatInputCommandInteraction, change: (target: string) => Promise<string>) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  // Resolve membership after the Discord round trip, just before accessing the session.
  const scope = ctx.sessionScope(i);
  const target = targets[scope];
  if (!canChangeSession(scope, i)) {
    const required = scope === 'channel' && !process.env.BOT_ADMIN_IDS?.trim() ? 'チャンネル管理' : 'Bot 管理者';
    await i.editReply(target + 'の変更には' + required + 'の権限が必要です。');
    return;
  }
  const result = await change(target);
  await replyWithResult(i, result);
}
