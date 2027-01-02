import { growthEnabled } from '../../core/config.js';
import { defaultGrowthCron } from '../../core/growth_settings.js';
import { resolveEffort } from '../../core/reasoning.js';
import { areFunctionManagementToolsEnabled, areScheduleManagementToolsEnabled } from '../../core/tool_features.js';
import { localVoiceModel, voiceSetupCommand } from '../../core/voice_model.js';
import { usesAiReflection } from '../../growth/model.js';
import { practiceEnabled } from '../../growth/practice.js';
import { curiosityEnabled, loadGrowthConfig } from '../../growth/runner.js';
import { displayValue, type ConsoleIO } from '../dialog.js';
import type { Values } from '../files.js';
import { languages, styles, type ChatConfig } from './chat.js';

export function featureSummary(policy: NodeJS.ProcessEnv) {
  const { learning, source } = loadGrowthConfig(policy);
  return [
    areFunctionManagementToolsEnabled(policy) && '関数',
    areScheduleManagementToolsEnabled(policy) && 'スケジュール',
    policy.VOICE_ENABLED === '1' && (policy.VOICE_API_BASE_URL ? 'ボイスチャット（外部音声合成）'
      : `ボイスチャット（Irodori-TTS v5 ${localVoiceModel(policy).label}、GPU・CPU 自動選択）`),
    learning && '成長',
    learning && curiosityEnabled(policy) && '好奇心',
    learning && practiceEnabled(policy) && '自主練習',
    source && '自己改修',
    source && policy.GROWTH_AUTO_APPLY === '1' && '自動採用',
    source && policy.GROWTH_PUSH === '1' && '自動送信',
  ].filter(Boolean).join('、') || 'なし';
}

export function preview(print: ConsoleIO['print'], id: string, policy: Values, config: ChatConfig, git: boolean, existingGit: boolean) {
  const approval = policy.PERMISSION_AUTO_APPROVE;
  const auto = approval === '' ? 'なし（手動）' : approval === undefined || approval === '*' || approval === 'all' ? 'すべて' : '一部';
  // Never echo arbitrary text from the workspace, including damaged settings.
  const language = languages.find(([code]) => code === config.language)?.[1] ?? '個別指定';
  const style = config.replyStyle === 'natural' ? '自然な文章' : styles.includes(config.replyStyle) ? config.replyStyle : '個別指定';
  print('【保存内容の確認】');
  const provider = policy.AGENT_PROVIDER || 'copilot';
  print('Bot　' + id + ' / ' + provider + ' / モデル ' + displayValue(policy.AGENT_MODEL || '既定') +
    ' / 推論 ' + (resolveEffort(provider, '', policy) ?? '既定'));
  print('Discord　応答 ' + (policy.RESPONSE_MODE || 'mention') + ' / 履歴 ' + (policy.SESSION_SCOPE || 'server') +
    ' / 管理者 ' + (policy.BOT_ADMIN_IDS ? policy.BOT_ADMIN_IDS.split(',').length + '人' : '未設定'));
  const clarification = config.clarification === 'ask' ? '先に質問' : config.clarification === 'suggest' ? '軽微なら仮定して回答' : 'AI に任せる';
  print('会話　' + language + ' / ' + style + ' / 不明点は' + clarification);
  print('機能　' + featureSummary(policy) + ' / 自動承認 ' + auto);
  if (growthEnabled(policy)) {
    const review = policy.GROWTH_CHAT_URL ? '専用の接続先' : '通常会話の接続先';
    print('振り返り　' + (!usesAiReflection(policy) ? 'ローカル' :
      review + ' / モデル ' + displayValue(policy.GROWTH_MODEL || '通常会話と同じ')));
    const { cron, timezone } = loadGrowthConfig(policy);
    const schedule = cron === defaultGrowthCron ? '毎日 3時' : cron;
    print('成長　管理者 ' + (policy.GROWTH_ADMIN_IDS ? policy.GROWTH_ADMIN_IDS.split(',').length + '人' : '未設定') +
      ' / 定期実行 ' + (schedule ? displayValue(schedule) + ' ' + displayValue(timezone) : 'なし'));
    if (policy.GROWTH_SOURCE_ENABLED === '1') print('自己改修でコミット済みの対象ファイルを AI に送信します。');
  }
  print('workspace/' + id + ' / Git ' + (existingGit ? '既存の履歴を維持' : git ? 'ローカルに作成' : 'なし'));
  if (policy.VOICE_ENABLED === '1') print('音声モデルの準備は ' + voiceSetupCommand(policy));
}
