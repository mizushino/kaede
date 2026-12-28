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
import { growthAiOrigin, usesAiReflection } from '../growth/model.js';
import { createPlanner } from '../growth/planner.js';
import { logger } from '../core/logger.js';

export const growthCommand = new SlashCommandBuilder()
  .setName('growth').setDescription('自分の会話から学ぶ設定と実験')
  .addSubcommand(s => s.setName('join').setDescription(usesAiReflection(process.env)
    ? 'このチャンネルで自分の会話の抜粋と評価の記録、振り返り用AIへの送信に同意して参加'
    : 'このチャンネルで自分の会話の抜粋と評価の記録に同意し、学習を開始'))
  .addSubcommand(s => s.setName('status').setDescription('自分の成長日記と提案を確認'))
  .addSubcommand(s => s.setName('run').setDescription('自分の経験を今すぐ振り返る'))
  .addSubcommand(s => s.setName('recheck').setDescription('期限切れや訂正された手順を一覧表示。ID指定で再確認して採用')
    .addIntegerOption(o => o.setName('page').setDescription('一覧のページ').setMinValue(1).setMaxValue(6))
    .addStringOption(o => o.setName('id').setDescription('内容を確認し、再承認する手順のID')))
  .addSubcommand(s => s.setName('approve').setDescription('検証済みの提案を自分の会話に採用'))
  .addSubcommand(s => s.setName('reject').setDescription('確認待ちの提案を却下'))
  .addSubcommand(s => s.setName('rollback').setDescription('最後に習得した手順を取り消す'))
  .addSubcommand(s => s.setName('compare').setDescription('自分の会話で手順を使った場合と使わない場合を比較する設定')
    .addBooleanOption(o => o.setName('enabled').setDescription('有効にすると約5回に1回手順を使わずに比較します')))
  .addSubcommand(s => s.setName('memory').setDescription('自分の手順の一覧・固定・保管・復元')
    .addStringOption(o => o.setName('action').setDescription('管理操作').addChoices(
      { name: '一覧', value: 'list' }, { name: '固定', value: 'pin' }, { name: '固定解除', value: 'unpin' },
      { name: '保管', value: 'archive' }, { name: '再承認して復元', value: 'restore' }))
    .addStringOption(o => o.setName('id').setDescription('操作する手順のID'))
    .addIntegerOption(o => o.setName('page').setDescription('一覧のページ').setMinValue(1).setMaxValue(24)))
  .addSubcommand(s => s.setName('recover').setDescription('自分の学習ファイルが破損した場合に手順を停止状態で復旧'))
  .addSubcommand(s => s.setName('monthly').setDescription('管理者用　会話と実行予算の月間レポート')
    .addStringOption(o => o.setName('month').setDescription('対象月 YYYY-MM')))
  .addSubcommand(s => s.setName('dashboard').setDescription('管理者用　月間の会話集計をオフラインHTMLで取得')
    .addStringOption(o => o.setName('month').setDescription('対象月 YYYY-MM')))
  .addSubcommand(s => s.setName('progress').setDescription('管理者用　開発計画、会話の振り返りと実行状況を確認'))
  .addSubcommand(s => s.setName('pause').setDescription('管理者用　このボットの自主実験と学習処理を停止'))
  .addSubcommand(s => s.setName('resume').setDescription('管理者用　このボットの学習処理を再開'))
  .addSubcommand(s => s.setName('doctor').setDescription('管理者用　保存先、実行予算、検証環境を診断'))
  .addSubcommand(s => s.setName('forget').setDescription('自分の学習データを削除して参加を終了'));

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
  const aiOrigin = growthAiOrigin(process.env);
  const channels = new GrowthChannels(dir, client.user!.id, createPlanner(process.env), aiOrigin, () => activeRevision(process.env));
  // Listen on the gateway so both SDK and MCP replies are observed. Never
  // guess the owner of a reply from the last message in a busy channel.
  client.on('messageCreate', message => {
    if (!message.guildId || message.author.id !== client.user?.id) return;
    const source = message.reference?.messageId;
    if (!source) return;
    const user = message.mentions.repliedUser?.id ?? message.channel.messages.cache.get(source)?.author.id;
    if (!user) return;
    try {
      channels.forChannel(message.channelId).reply(user, source, message.id, message.content);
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
        await interaction.editReply(action === 'pause' ? '学習処理を停止しました。会話と参加済みの経験記録は継続します。' : '学習処理を再開しました。');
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
      case 'join':
        store.join(user);
        text = 'このチャンネルの学習に参加しました。会話の抜粋と評価を最大100件・30日分記録します。/growth forget で学習データを削除できます。';
        break;
      case 'forget':
        store.forget(user);
        text = 'このチャンネルの学習データを削除し、参加を終了しました。';
        break;
      case 'compare': text = store.compare(user,interaction.options.getBoolean('enabled') ?? undefined); break;
      case 'memory': text = store.memory(user,interaction.options.getString('action') ?? 'list',
        interaction.options.getString('id') ?? undefined, interaction.options.getInteger('page') ?? 1); break;
      case 'recheck': text = store.recheck(user, interaction.options.getString('id') ?? undefined, interaction.options.getInteger('page') ?? 1); break;
      case 'run': text = await withControl(process.env, () => store.reflect(user)); break;
      case 'approve': case 'reject': case 'rollback': text = store.review(user, action); break;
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
    await interaction.editReply(error instanceof GrowthPaused ? error.message : error instanceof BudgetExceeded ? '学習予算の上限に達しました。' : '学習処理が失敗しました。設定と保存先を確認してください。');
  }
}
