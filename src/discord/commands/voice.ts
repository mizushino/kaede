import { ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder,
  type AutocompleteInteraction, type ChatInputCommandInteraction } from 'discord.js';
import { canManageChannel } from '../../security/admin.js';
import { replyWithResult } from './result.js';
import type { CommandMember, Commands } from './types.js';

export const command = new SlashCommandBuilder()
  .setName('voice')
  .setDescription('ボイスチャットで会話する')
  .setContexts(InteractionContextType.Guild)
  .addSubcommand(sub => sub.setName('join').setDescription('通話にBotを呼び、参加者の音声認識とAIへの送信を開始。自分の音声認識がオフなら再開'))
  .addSubcommand(sub => sub.setName('leave').setDescription('管理者がこのサーバーの通話からBotを退出させる'))
  .addSubcommand(sub => sub.setName('status').setDescription('読み上げの声・音量と通話での音声認識・応答の状態を確認'))
  .addSubcommand(sub => sub.setName('set').setDescription('管理者がこのサーバーの読み上げの声を変更')
    .addStringOption(o => o.setName('voice').setDescription('登録した声の名前（拡張子なし）または custom（声の説明文）')
      .setRequired(true).setAutocomplete(true).setMaxLength(100)))
  .addSubcommand(sub => sub.setName('volume').setDescription('管理者がこのサーバーの読み上げ音量を変更')
    .addIntegerOption(o => o.setName('percent').setDescription('音量（1〜100%、100 で元の音量に戻す）')
      .setMinValue(1).setMaxValue(100).setRequired(true)))
  .addSubcommand(sub => sub.setName('history').setDescription('このボイスチャンネルでの自分の会話履歴と振り返り状況を本人だけに表示')
    .addIntegerOption(o => o.setName('page').setDescription('新しい順のページ番号').setMinValue(1)));

const timestamp = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', dateStyle: 'short', timeStyle: 'short' });

function canManageVoice(i: CommandMember) {
  return canManageChannel(i.user.id, !!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild));
}

export function choices(ctx: Commands, i: AutocompleteInteraction) {
  return i.guild && i.options.getSubcommand(false) === 'set' && canManageVoice(i) ? ctx.voice?.voiceChoices ?? [] : [];
}

function sharingNotice(scope: ReturnType<Commands['sessionScope']>) {
  if (scope === 'global') return '履歴は同じ Bot で global を使う別のサーバーとも共有します。';
  if (scope === 'server') return '履歴はこのサーバーのほかのチャンネルとも共有します。';
  return '履歴はボイスチャンネル内のチャットと共有します。';
}

export function manageVoice(voice: NonNullable<Commands['voice']>, guildId: string, member: CommandMember,
  action: 'leave' | 'set' | 'volume', value?: number | string) {
  if (!canManageVoice(member)) return 'Bot 管理者の権限が必要です。未設定の場合はサーバー管理権限が必要です。';
  if (action === 'set') return typeof value === 'string' ? voice.setVoice(guildId, value) : '声の名前を指定してください。';
  if (action === 'volume') return typeof value === 'number' ? voice.setVolume(guildId, value) : '音量を指定してください。';
  voice.leave(guildId);
  return 'このサーバーの通話を終了しました。';
}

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
  } else if (sub === 'status') {
    const summary = voice.settingsSummary(guild.id, canManageVoice(i)) + '\n' + sharingNotice(ctx.sessionScope(i));
    await reply(channel?.type === ChannelType.GuildVoice ? summary + '\n' + voice.status(channel, id) : summary);
  } else if (sub === 'leave' || sub === 'set' || sub === 'volume') {
    const value = sub === 'set' ? i.options.getString('voice', true)
      : sub === 'volume' ? i.options.getInteger('percent', true) : undefined;
    const result = manageVoice(voice, guild.id, i, sub, value);
    await replyWithResult(i, result, { immediatePrivate: true });
  } else if (sub !== 'join') {
    await reply('コマンド一覧を更新してから、もう一度お試しください。');
  } else if (channel?.type !== ChannelType.GuildVoice) {
    await reply('先に通常のボイスチャンネルに参加してください。');
  } else {
    const result = await voice.joinAfterAcknowledgement(channel, id, () => i.deferReply({ flags: MessageFlags.Ephemeral }));
    await replyWithResult(i, result);
  }
}
