import { isAdmin } from '../security/admin.js';
import { monthly } from '../growth/report.js';
import { growthCycle, progress } from '../growth/cycle.js';
import { GrowthPaused, isPaused, setPaused } from '../growth/stop.js';
import { GrowthRunner, loadGrowthConfig } from '../growth/runner.js';
import { diagnosis } from '../growth/health.js';
import { withControl, BudgetExceeded } from '../growth/control.js';
import { activeRevision } from '../growth/workspace.js';
import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction, type Client, type ClientEvents } from 'discord.js';
import { GrowthChannels } from '../growth/store.js';
import { createPlanner } from '../growth/planner.js';
import { logger } from '../core/logger.js';
import { observeReplies } from './delivery.js';

export const growthCommand = new SlashCommandBuilder()
  .setName('growth').setDescription('自分の会話から学ぶ設定と実験')
  .addSubcommand(s => s.setName('status').setDescription('自分の成長日記と習得した手順を確認'))
  .addSubcommand(s => s.setName('run').setDescription('自分の経験を今すぐ振り返る'))
  .addSubcommand(s => s.setName('rollback').setDescription('最後に習得した手順を取り消す'))
  .addSubcommand(s => s.setName('compare').setDescription('自分の会話で手順を使った場合と使わない場合を比較する設定')
    .addBooleanOption(o => o.setName('enabled').setDescription('有効にすると約5回に1回手順を使わずに比較します')))
  .addSubcommand(s => s.setName('memory').setDescription('自分の手順の一覧・保管・復元')
    .addStringOption(o => o.setName('action').setDescription('管理操作').addChoices(
      { name: '一覧', value: 'list' }, { name: '保管', value: 'archive' }, { name: '復元', value: 'restore' }))
    .addStringOption(o => o.setName('id').setDescription('操作する手順のID'))
    .addIntegerOption(o => o.setName('page').setDescription('一覧のページ').setMinValue(1)))
  .addSubcommand(s => s.setName('recover').setDescription('自分の学習ファイルが破損した場合に手順を復旧'))
  .addSubcommand(s => s.setName('monthly').setDescription('管理者用　会話と AI 利用量の月間レポート')
    .addStringOption(o => o.setName('month').setDescription('対象月 YYYY-MM')))
  .addSubcommand(s => s.setName('dashboard').setDescription('管理者用　月間の会話集計をオフラインHTMLで取得')
    .addStringOption(o => o.setName('month').setDescription('対象月 YYYY-MM')))
  .addSubcommand(s => s.setName('progress').setDescription('管理者用　開発計画、会話の振り返りと実行状況を確認'))
  .addSubcommand(s => s.setName('pause').setDescription('管理者用　このボットの自主実験と学習処理を停止'))
  .addSubcommand(s => s.setName('resume').setDescription('管理者用　このボットの学習処理を再開'))
  .addSubcommand(s => s.setName('doctor').setDescription('管理者用　保存先、実験・コミットの残り枠、検証環境を診断'))
  .addSubcommand(s => s.setName('forget').setDescription('このチャンネルの自分の学習データを削除。次の依頼から新しく学習'));

type ResetSession = (session: string, channelId: string) => void | Promise<void>;

export function startGrowth(client: Client, dir: string, reset: ResetSession) {
  const channels = setupGrowth(client, dir, reset);
  const config = loadGrowthConfig();
  const runner = new GrowthRunner(config, {
    async reflect() {
      if (!isPaused(process.env)) await growthCycle(process.env, config, channels);
    },
  });
  runner.start();
  return {
    channels,
    handle: (interaction: ChatInputCommandInteraction) => handleGrowthCommand(interaction, channels, reset),
    stop: () => runner.stop(),
  };
}

export function setupGrowth(client: Client, dir: string, reset: ResetSession) {
  const channels = new GrowthChannels(dir, client.user!.id, createPlanner(process.env), () => activeRevision(process.env));
  observeReplies(client, (channel, user, source, id, content) => {
    try {
      channels.forChannel(channel).reply(user, source, id, content);
    } catch { logger.warn('[Growth] Failed to capture reply'); }
  });
  for (const event of ['messageReactionAdd', 'messageReactionRemove'] as const) {
    client.on(event, async (...[reaction, user]: ClientEvents[typeof event]) => {
      if (!reaction.message.guildId || user.bot) return;
      const emoji = reaction.emoji.name;
      if (emoji !== '👍' && emoji !== '👎') return;
      try {
        const store = channels.forChannel(reaction.message.channelId);
        const previous = store.session(user.id);
        if (!previous) return;
        store.feedback(user.id, reaction.message.id, emoji === '👍' ? 'up' : 'down', event === 'messageReactionRemove');
        if (previous !== store.session(user.id)) await reset(previous, reaction.message.channelId);
      } catch { logger.warn('[Growth] Failed to process feedback'); }
    });
  }
  return channels;
}

export async function handleGrowthCommand(
  interaction: ChatInputCommandInteraction, channels: GrowthChannels | undefined, reset: ResetSession,
) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!channels || !interaction.guildId) {
    await interaction.editReply('このチャンネルでは学習を利用できません。');
    return;
  }
  const action = interaction.options.getSubcommand();
  const user = interaction.user.id;
  try {
    if (['pause', 'resume', 'doctor', 'progress', 'monthly', 'dashboard'].includes(action)) {
      // Changes affect every guild served by this bot. Guild membership or
      // server administrator privileges alone do not grant this authority.
      if (!isAdmin(user, process.env, 'GROWTH_ADMIN_IDS')) {
        await interaction.editReply('この操作はボットの成長管理者専用です。');
        return;
      }
      if (action === 'monthly' || action === 'dashboard') {
        const month = interaction.options.getString('month') ?? undefined;
        if (month && !/^\d{4}-(0[1-9]|1[012])$/.test(month)) {
          await interaction.editReply('対象月は YYYY-MM で指定してください。');
          return;
        }
        const result = monthly(process.env, month, action === 'dashboard');
        await interaction.editReply(action === 'dashboard'
          ? { files: [{ attachment: Buffer.from(result), name: 'growth.html' }] } : result);
      }
      else if (action === 'progress') await interaction.editReply(progress(process.env));
      else if (action === 'doctor') await interaction.editReply(await diagnosis(process.env));
      else {
        setPaused(process.env, action === 'pause');
        await interaction.editReply(action === 'pause' ? '学習処理を停止しました。会話と経験の記録は継続します。' : '学習処理を再開しました。');
      }
      return;
    }
    const store = channels.forChannel(interaction.channelId);
    if (action === 'recover') {
      await interaction.editReply(store.recover(user));
      return;
    }
    let previous: string | undefined;
    try { previous = store.session(user); } catch (error) { if (action !== 'forget') throw error; }
    let text: string;
    switch (action) {
      case 'forget':
        store.forget(user);
        text = 'このチャンネルの学習データを削除しました。次の依頼から新しく学習します。';
        break;
      case 'compare': text = store.compare(user,interaction.options.getBoolean('enabled') ?? undefined); break;
      case 'memory': text = store.memory(user,interaction.options.getString('action') ?? 'list',
        interaction.options.getString('id') ?? undefined, interaction.options.getInteger('page') ?? 1); break;
      case 'run': text = await withControl(process.env, () => store.reflect(user)); break;
      case 'rollback': text = store.rollback(user); break;
      default: text = store.status(user);
    }
    if (previous && previous !== store.session(user)) {
      try {
        await reset(previous, interaction.channelId);
      } catch {
        text += '\n以前の個人セッションのリセットを確認できませんでした。AI 側に会話履歴が残っている場合があります。';
      }
    }
    await interaction.editReply({ content: text, allowedMentions: { parse: [] } });
  } catch (error) {
    await interaction.editReply(error instanceof GrowthPaused ? error.message : error instanceof BudgetExceeded ? '実行時間または実行回数の上限に達しました。' : '学習処理が失敗しました。設定と保存先を確認してください。');
  }
}
