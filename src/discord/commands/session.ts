import { MessageFlags, PermissionFlagsBits, type ChatInputCommandInteraction } from 'discord.js';
import { canManageChannel, isAdmin } from '../../security/admin.js';
import type { CommandMember, Commands } from './types.js';
import { replyWithResult } from './result.js';

const targets = {
  personal: 'あなたの個人セッション',
  channel: 'このチャンネルの共有セッション',
  server: 'このサーバー全体の共有セッション',
  global: 'この Bot で global を使う全サーバーの共有セッション',
};

export function canChangeSession(scope: keyof typeof targets, i: CommandMember) {
  if (scope === 'personal') return true;
  if (scope === 'channel') return canManageChannel(i.user.id, !!i.memberPermissions?.has(PermissionFlagsBits.ManageChannels));
  return isAdmin(i.user.id);
}

export function sessionAccess(scope: keyof typeof targets, member: CommandMember) {
  const target = targets[scope];
  if (canChangeSession(scope, member)) return { target };
  const required = scope === 'channel' && !process.env.BOT_ADMIN_IDS?.trim() ? 'チャンネル管理' : 'Bot 管理者';
  return { error: target + 'の変更には' + required + 'の権限が必要です。' };
}

export async function changeSession(ctx: Commands, i: ChatInputCommandInteraction, change: (target: string) => Promise<string>) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  // Resolve membership after the Discord round trip, just before accessing the session.
  const access = sessionAccess(ctx.sessionScope(i), i);
  if (access.error !== undefined) {
    await i.editReply(access.error);
    return;
  }
  const result = await change(access.target);
  await replyWithResult(i, result);
}
