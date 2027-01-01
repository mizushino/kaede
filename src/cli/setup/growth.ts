import { validate as validCron } from 'node-cron';
import { growthEnabled } from '../../core/config.js';
import { defaultGrowthCron, defaultGrowthTimezone, growthLimits, growthTimezone, validGrowthLimit } from '../../core/growth_settings.js';
import { usesAiReflection } from '../../growth/model.js';
import { practiceEnabled } from '../../growth/practice.js';
import { curiosityEnabled } from '../../growth/runner.js';
import { acceptanceRules } from '../../growth/review.js';
import type { Choice } from '../dialog.js';
import { applyGrowthPreset, growthPreset } from '../growth_presets.js';
import { ids, validUrl, type Questions } from './fields.js';

export async function configureGrowth(q: Questions) {
  const { ask, policy, secrets, print } = q;
  print('成長を有効にすると全サーバーの応答対象の会話を期限なしで保存します。');
  print('AI で振り返る場合は会話本文を送信します。自主練習では会話のない日も AI を使い、自己改修ではコミット済みの対象ファイルも送信します。');
  print('AI の利用には料金が発生する場合があります。自動採用や GitHub への送信は個別に設定できます。');
  const current = growthPreset(policy);
  const choices: Choice[] = [
    ['off', '無効'],
    ['local', '会話から学習（ローカルで振り返り）'],
    ['chat', 'AI による振り返りと学習'],
    ['training', '自主練習を含む成長'],
    ['source', '自主練習と自己改修を含む成長'],
    ['custom', '個別に設定する'],
  ];
  if (current === 'custom') choices.push(['keep', '現在の個別設定を維持']);
  const preset = await ask('成長機能の利用レベル', { choices, initial: current === 'custom' ? 'keep' : current });
  if (preset === 'custom') {
    await configureIndividualGrowth(q);
    return 'custom';
  }
  if (preset === 'keep' || (preset === current && policy.GROWTH_ENABLED !== undefined)) return;
  if (preset !== 'off' && policy.GROWTH_CHAT_URL) print('保存時に振り返り専用の接続先・モデル・キーを解除します。');
  applyGrowthPreset(policy, secrets, preset);
  return preset;
}

export async function configureIndividualGrowth({ ask, policy, secrets, toggle, field, model, secret, clearCredentials }: Questions) {
  const training = growthEnabled(policy) && practiceEnabled(policy);
  policy.GROWTH_ENABLED = '1';
  await field('GROWTH_ADMIN_IDS', '成長機能の管理者 ID（Discord ユーザー ID、カンマ区切り）', policy.BOT_ADMIN_IDS, ids);
  const curious = await toggle('GROWTH_CURIOSITY_ENABLED', '好奇心による提案と目標設定', curiosityEnabled(policy));
  const ai = await ask('振り返り用 AI', {
    choices: [
      ['chat', '通常会話の AI に会話本文を自動送信'],
      ['custom', '専用の接続先に会話本文を自動送信'],
      ['local', 'ローカルで振り返る（会話本文の送信なし）'],
    ],
    initial: !usesAiReflection(policy) ? 'local' : policy.GROWTH_CHAT_URL ? 'custom' : 'chat',
  });
  policy.GROWTH_REFLECT_WITH_AI = ai === 'local' ? '0' : '1';
  if (ai === 'custom') {
    const previousUrl = policy.GROWTH_CHAT_URL;
    const url = await field('GROWTH_CHAT_URL', '振り返り先 URL（対象の会話本文を送信）', '', validUrl);
    if (url !== previousUrl) {
      clearCredentials('GROWTH_API_KEY');
      delete policy.GROWTH_MODEL;
    }
    await model('専用モデル名', 'GROWTH_MODEL', true);
    await secret('GROWTH_API_KEY', '専用 API キー（任意）', true);
  } else {
    if (policy.GROWTH_CHAT_URL) delete policy.GROWTH_MODEL;
    delete policy.GROWTH_CHAT_URL;
    delete secrets.GROWTH_API_KEY;
    if (ai === 'chat') await model('振り返り用モデル', 'GROWTH_MODEL');
  }
  if (curious && ai !== 'local') await toggle('GROWTH_TRAINING_ENABLED', '毎日自主練習する（会話がない日も AI を利用）', training);
  if (await toggle('GROWTH_SOURCE_ENABLED', '自己改修（コミットしたファイルを AI に送信）')) {
    if (await toggle('GROWTH_AUTO_APPLY', '検証済み変更の自動採用')) {
      await field('GROWTH_ACCEPTANCE_JSON', 'ファイルごとの合格条件（JSON）', '', value => {
        try { return Object.keys(acceptanceRules({ GROWTH_ACCEPTANCE_JSON: value })).length > 0; }
        catch { return false; }
      });
    }
    const previousRepo = policy.GROWTH_REPOSITORY;
    await field('GROWTH_REPOSITORY', '非公開 GitHub 連携先（owner/repo、空で未設定、接続は別途実行）', '',
      value => !value || (/^[a-z\d-]+\/[a-z\d][\w.-]*$/i.test(value) && !/\.git$/i.test(value) && value.toLowerCase() !== 'mizushino/kaede'));
    if (previousRepo !== policy.GROWTH_REPOSITORY) policy.GROWTH_PUSH = '0';
    if (policy.GROWTH_REPOSITORY) await toggle('GROWTH_PUSH', '接続後にコミット履歴を自動送信');
    else policy.GROWTH_PUSH = '0';
  }
}

export async function configureSchedule({ ask, field, policy }: Questions) {
  policy.GROWTH_CRON = await ask('実行時刻（手入力は cron）', {
    choices: [[defaultGrowthCron, '毎日 3時'], ['0 6 * * *', '毎日 6時'], ['0 0 * * *', '毎日 0時'], ['off', '定期実行しない']],
    initial: policy.GROWTH_CRON || defaultGrowthCron, custom: true, check: v => v === 'off' || validCron(v),
  });
  policy.GROWTH_TIMEZONE = await ask('タイムゾーン', {
    choices: [defaultGrowthTimezone, 'UTC'], initial: growthTimezone(policy), custom: true,
    check: v => {
      try { new Intl.DateTimeFormat('ja', { timeZone: v }); return true; } catch { return false; }
    },
  });
  policy.GROWTH_OBJECTIVES = await ask('管理者の成長目標', {
    choices: [['', '指定しない'], '会話を簡潔に', '説明をわかりやすく', '回答の正確さを高める'],
    initial: policy.GROWTH_OBJECTIVES, custom: true, clearable: true,
  });
  for (const [key, label] of [
    ['GROWTH_MAX_EXPERIMENTS', '1 日の実験数'],
    ['GROWTH_MAX_COMMITS_PER_DAY', '1 日のコミット数'],
    ['GROWTH_MAX_RUNTIME_MINUTES', '1 回の処理時間（分）'],
    ['GROWTH_MAX_RETRIES', '一時障害の追加試行回数'],
  ] as const) {
    await field(key, label, String(growthLimits[key].initial), v => validGrowthLimit(key, v));
  }
}
