import { ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { apiVoice } from '../../core/config.js';
import { canManageChannel } from '../../security/admin.js';
import type { Commands } from './types.js';

export const command = new SlashCommandBuilder()
  .setName('voice')
  .setDescription('ボイスチャットで会話する')
  .setContexts(InteractionContextType.Guild)
  .addSubcommand(sub => sub.setName('join').setDescription('文字起こし・AI送信・履歴の保存と共有（/scope で範囲を確認）・ツール利用・GROWTH有効時の学習に同意して参加'))
  .addSubcommand(sub => sub.setName('leave').setDescription('自分の音声認識を終了。履歴は継続し、最後の一人ならBotも退出'))
  .addSubcommand(sub => sub.setName('status').setDescription('読み上げの声・音量と通話での音声認識・応答の状態を確認'))
  .addSubcommand(sub => sub.setName('set').setDescription('管理者がこのサーバーの読み上げの声を変更（外部音声合成 API 専用）')
    .addStringOption(o => o.setName('voice').setDescription('登録音声または custom（VoiceDesign）').setRequired(true)
      .addChoices(...apiVoice.options.map(value => ({ name: value, value })))))
  .addSubcommand(sub => sub.setName('volume').setDescription('管理者がこのサーバーの読み上げ音量を変更')
    .addIntegerOption(o => o.setName('percent').setDescription('音量（1〜100%、100 で元の音量に戻す）')
      .setMinValue(1).setMaxValue(100).setRequired(true)))
  .addSubcommand(sub => sub.setName('history').setDescription('このボイスチャンネルでの自分の会話履歴と振り返り状況を本人だけに表示')
    .addIntegerOption(o => o.setName('page').setDescription('新しい順のページ番号').setMinValue(1)))
  .addSubcommand(sub => sub.setName('stop').setDescription('管理者がこのサーバーの通話を終了'));

const timestamp = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', dateStyle: 'short', timeStyle: 'short' });

function sharingNotice(scope: ReturnType<Commands['sessionScope']>) {
  if (scope === 'global') return 'この通話の内容は、同じ Bot で global を使う別のサーバーの返信や通話にも使われます。';
  if (scope === 'server') return 'この通話の内容は、このサーバーのほかのチャンネルでの返信にも使われます。';
  return 'この通話の履歴は、ボイスチャンネル内のチャットと共有します。';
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
  } else if (sub === 'leave') {
    await reply(voice.leave(guild.id, id) ? 'あなたの音声認識を終了しました。' : 'あなたの音声認識はオフです。');
  } else if (sub === 'status') {
    const current = voice.currentVoice(guild.id);
    const source = current ? `\`${current}\`` : 'ローカル合成';
    const summary = `このサーバーの読み上げは ${source}、音量は ${voice.currentVolume(guild.id)}% です。\n` + sharingNotice(ctx.sessionScope(i));
    await reply(channel?.type === ChannelType.GuildVoice ? summary + '\n' + voice.status(channel, id) : summary);
  } else if (sub === 'stop' || sub === 'set' || sub === 'volume') {
    if (!canManageChannel(id, !!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild))) {
      await reply('Bot 管理者の権限が必要です。未設定の場合はサーバー管理権限が必要です。');
      return;
    }
    if (sub === 'set') {
      const selected = apiVoice.safeParse(i.options.getString('voice', true));
      await reply(selected.success ? voice.setVoice(guild.id, selected.data) : '候補から声を選んでください。');
    } else if (sub === 'volume') {
      await reply(voice.setVolume(guild.id, i.options.getInteger('percent', true)));
    } else {
      voice.stop(guild.id);
      await reply('このサーバーの通話を終了しました。');
    }
  } else if (channel?.type !== ChannelType.GuildVoice) {
    await reply('先に通常のボイスチャンネルに参加してください。');
  } else if (sub === 'join') {
    const [, result] = await Promise.all([
      i.deferReply({ flags: MessageFlags.Ephemeral }), voice.join(channel, id, sharingNotice(ctx.sessionScope(i))),
    ]);
    await i.editReply(result);
  }
}
