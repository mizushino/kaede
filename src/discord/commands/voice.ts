import { ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { canManageChannel } from '../../security/admin.js';
import type { Commands } from './types.js';

export const command = new SlashCommandBuilder()
  .setName('voice')
  .setDescription('ボイスチャットで会話する')
  .setContexts(InteractionContextType.Guild)
  .addSubcommand(sub => sub.setName('join').setDescription('文字起こし・AI送信・履歴の保存・チャットと同じツールの利用と返信・GROWTH有効時の学習に同意して参加'))
  .addSubcommand(sub => sub.setName('leave').setDescription('自分の音声認識を終了。履歴は継続し、最後の一人ならBotも退出'))
  .addSubcommand(sub => sub.setName('status').setDescription('今いる通話での音声認識と応答の状態を確認'))
  .addSubcommand(sub => sub.setName('history').setDescription('このボイスチャンネルでの自分の会話履歴と振り返り状況を本人だけに表示')
    .addIntegerOption(o => o.setName('page').setDescription('新しい順のページ番号').setMinValue(1)))
  .addSubcommand(sub => sub.setName('stop').setDescription('管理者がこのサーバーの通話を終了'));

const timestamp = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', dateStyle: 'short', timeStyle: 'short' });

function historyPage(entries: ReturnType<NonNullable<Commands['voiceHistory']>>, page: number) {
  if (!entries.length) return 'このボイスチャンネルには、あなたの音声履歴がまだありません。';
  // Keep exchanges together when possible, and leave space for the heading and code fences.
  const limit = 1900;
  const pages: string[] = [];
  let current = '';
  for (const { at, reviewed, turns } of entries.toReversed()) {
    const lines = turns.map(({ role, text }) => (role === 'user' ? 'あなた' : 'Bot') + '　' +
      text.replaceAll('`', '｀').replaceAll('@', '＠').replace(/\s+/g, ' '));
    const entry = [timestamp.format(at) + (reviewed ? '　振り返り済み' : '　振り返り待ち'), ...lines].join('\n');
    if (current && current.length + 2 + entry.length > limit) {
      pages.push(current);
      current = '';
    }
    current = current ? current + '\n\n' + entry : entry;
    while (current.length > limit) {
      const cut = /[\uD800-\uDBFF]/.test(current[limit - 1]) ? limit - 1 : limit;
      pages.push(current.slice(0, cut));
      current = current.slice(cut);
    }
  }
  pages.push(current);
  if (!Number.isInteger(page) || page < 1 || page > pages.length) return `ページは1〜${pages.length}です。`;
  return `**あなたの音声履歴**　${page}/${pages.length}（新しい順・日本時間）\n\`\`\`\n${pages[page - 1]}\n\`\`\``;
}

export async function run(ctx: Commands, i: ChatInputCommandInteraction) {
  const reply = (content: string) => i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  const voice = ctx.voice;
  const guild = i.guild;
  if (!voice || !guild) {
    await reply('サーバー内で使用してください。');
    return;
  }
  const sub = i.options.getSubcommand();
  const id = i.user.id;
  const channel = guild.voiceStates.cache.get(id)?.channel;
  if (sub === 'history') {
    const target = i.channel?.type === ChannelType.GuildVoice ? i.channel : channel;
    if (!ctx.voiceHistory) await reply('音声履歴は GROWTH が有効なときに利用できます。');
    else if (target?.type !== ChannelType.GuildVoice) await reply('履歴を確認したいボイスチャンネルのチャットで実行してください。');
    else await reply(historyPage(ctx.voiceHistory(target.id, id), i.options.getInteger('page') ?? 1));
  } else if (sub === 'leave') {
    await reply(voice.leave(guild.id, id) ? 'あなたの音声認識を終了しました。' : 'あなたの音声認識はオフです。');
  } else if (sub === 'stop') {
    if (!canManageChannel(id, !!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild))) {
      await reply('Bot 管理者の権限が必要です。未設定の場合はサーバー管理権限が必要です。');
      return;
    }
    voice.stop(guild.id);
    await reply('このサーバーの通話を終了しました。');
  } else if (channel?.type !== ChannelType.GuildVoice) {
    await reply('先に通常のボイスチャンネルに参加してください。');
  } else if (sub === 'join') {
    const [, result] = await Promise.all([i.deferReply({ flags: MessageFlags.Ephemeral }), voice.join(channel, id)]);
    await i.editReply(result);
  } else {
    await reply(voice.status(channel, id));
  }
}
