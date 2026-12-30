import { isAdmin } from '../security/admin.js';
import { dashboard, monthly } from '../growth/report.js';
import { growthCycle, progress } from '../growth/cycle.js';
import { GrowthPaused, isPaused, setPaused } from '../growth/stop.js';
import { GrowthRunner, loadGrowthConfig } from '../growth/runner.js';
import { diagnosis } from '../growth/health.js';
import { withControl, BudgetExceeded, PermanentFailure } from '../growth/control.js';
import { InferenceFailed, InputTooLarge, InvalidModelResponse } from '../growth/model.js';
import { activeRevision } from '../growth/workspace.js';
import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction, type Client, type ClientEvents } from 'discord.js';
import { GrowthChannels } from '../growth/store.js';
import { createPlanner } from '../growth/planner.js';
import { logger } from '../core/logger.js';
import { discordChunks, observeReplies } from './delivery.js';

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
  .addSubcommand(s => s.setName('dashboard').setDescription('管理者用　会話の月間集計と日別の内訳をMarkdownで表示')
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

function failureMessage(action: string, error: unknown) {
  if (error instanceof GrowthPaused) return error.message;
  if (error instanceof BudgetExceeded) return '実行時間または実行回数の上限に達しました。';
  // The exception may contain conversations, provider credentials or local paths.
  function failure(reason: string, message: string) {
    logger.warn(`[Growth] /growth ${action} failed (${reason})`);
    return message;
  }
  if (error instanceof InvalidModelResponse) {
    return failure('invalid AI response: ' + error.reason,
      'AI の学習提案を検証できませんでした。対象の会話は未処理のままです。/growth run で再試行できます。');
  }
  if (error instanceof InputTooLarge) {
    return failure('input too large', 'AI が受け取れる長さを超えた会話が残っています。管理者にモデルの入力上限の確認を依頼してください。');
  }
  if (error instanceof PermanentFailure) {
    return failure('AI request rejected', 'AI が学習リクエストを拒否しました。管理者に接続先と認証設定の確認を依頼してください。');
  }
  if (error instanceof InferenceFailed) {
    return failure('AI unavailable', 'AI の応答を取得できませんでした。時間をおいて /growth run で再試行してください。');
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code && ['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'EDQUOT', 'EIO', 'ERR_SQLITE_ERROR'].includes(code)) {
    return failure(code, '学習データにアクセスできませんでした。管理者に保存先の権限と空き容量の確認を依頼してください。');
  }
  return failure('unexpected error', '学習処理に失敗しました。管理者に /growth doctor での診断を依頼してください。');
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
        if (action === 'monthly') {
          await interaction.editReply(monthly(process.env, month));
          return;
        }
        const [first, ...rest] = discordChunks(dashboard(process.env, month));
        const allowedMentions = { parse: [] };
        await interaction.editReply({ content: first, allowedMentions });
        for (const content of rest) {
          await interaction.followUp({ content, allowedMentions, flags: MessageFlags.Ephemeral });
        }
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
        text = 'このチャンネルのあなたの学習データを削除しました。次の依頼から新しく学習します。共有の会話履歴は残ります。';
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
    await interaction.editReply(failureMessage(action, error));
  }
}
