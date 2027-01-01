import { existsSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validate as validCron } from 'node-cron';
import { apiVoice, growthEnabled, listBots, providers, sessionScope, validatePolicy, voiceApiBaseUrl } from '../core/config.js';
import { defaultGrowthCron, defaultGrowthTimezone, growthLimits, growthTimezone, validGrowthLimit } from '../core/growth_settings.js';
import { chatSettings, readConversation } from '../core/customization.js';
import { modelChoices } from '../core/model_choices.js';
import { areFunctionManagementToolsEnabled, areScheduleManagementToolsEnabled } from '../core/tool_features.js';
import { usesAiReflection } from '../growth/model.js';
import { practiceEnabled } from '../growth/practice.js';
import { curiosityEnabled, loadGrowthConfig } from '../growth/runner.js';
import { acceptanceRules } from '../growth/review.js';
import { Cancelled, dialog, displayValue, OperatorError, yesNo, type Ask, type Choice, type ConsoleIO } from './dialog.js';
import { discordOwnerId } from './discord_owner.js';
import { applyGrowthPreset, growthPreset } from './growth_presets.js';
import { locations, managementWarning, readSettings, safePath, validName, watchSettings, type Paths, type Values } from './files.js';

const nonempty = (value: string) => !!value && !/[\x00-\x1f\x7f-\x9f]/.test(value);
const ids = (value: string) => !value || /^\d{1,20}(,\s*\d{1,20})*$/.test(value);
const validUrl = (value: string) => {
  try {
    const url = new URL(value);
    return !url.username && !url.password && ['http:', 'https:'].includes(url.protocol);
  } catch { return false; }
};

const sections = [
  ['ai', 'AI と認証'], ['discord', 'Discord'], ['chat', '会話スタイル'],
  ['tools', '管理ツール'], ['voice', 'ボイスチャット'], ['growth', '成長'], ['details', '詳細設定'],
] as const;

const languages = [
  ['auto', '相手の言語に合わせる'], ['ja', '日本語'], ['en', '英語'], ['zh', '中国語'], ['ko', '韓国語'],
] as const;
const styles = ['簡潔', '箇条書き', '結論を先に', '詳しく説明'];
type ChatConfig = ReturnType<typeof chatSettings.parse>;

export function featureSummary(policy: NodeJS.ProcessEnv) {
  const { learning, source } = loadGrowthConfig(policy);
  return [
    areFunctionManagementToolsEnabled(policy) && '関数',
    areScheduleManagementToolsEnabled(policy) && 'スケジュール',
    policy.VOICE_ENABLED === '1' && (policy.VOICE_API_BASE_URL ? 'ボイスチャット（外部音声合成）' : 'ボイスチャット（Irodori-TTS v5 GPU・CPU 自動選択）'),
    learning && '成長',
    learning && curiosityEnabled(policy) && '好奇心',
    learning && practiceEnabled(policy) && '自主練習',
    source && '自己改修',
    source && policy.GROWTH_AUTO_APPLY === '1' && '自動採用',
    source && policy.GROWTH_PUSH === '1' && '自動送信',
  ].filter(Boolean).join('、') || 'なし';
}

function questions(ask: Ask, print: ConsoleIO['print'], policy: Values, secrets: Values) {
  const clearCredentials = (...keys: string[]) => {
    if (keys.some(key => secrets[key])) print('接続先を変更したため、以前の認証情報は引き継ぎません。');
    for (const key of keys) delete secrets[key];
  };
  const field = async (key: string, label: string, fallback = '', check?: (value: string) => boolean) =>
    policy[key] = await ask(label, { initial: policy[key] ?? fallback, check, clearable: !check || check === ids || key === 'GROWTH_REPOSITORY' });
  const secret = async (key: string, label: string, optional = false) => {
    const value = await ask(label, { initial: secrets[key], hidden: true, clearable: optional,
      check: v => (!v && optional) || nonempty(v) });
    if (value) secrets[key] = value;
    else delete secrets[key];
  };
  const toggle = async (key: string, label: string, initial = policy[key] === '1') => {
    const value = await yesNo(ask, label, initial);
    policy[key] = value ? '1' : '0';
    return value;
  };
  const model = async (label: string, key: 'AGENT_MODEL' | 'GROWTH_MODEL', required = false) => {
    const growth = key === 'GROWTH_MODEL';
    const choices: Choice[] = modelChoices(policy, growth && !!policy.GROWTH_CHAT_URL);
    if (policy[key] && !choices.includes(policy[key])) choices.push([policy[key], '現在のモデル（' + policy[key] + '）']);
    if (!required) choices.unshift(['', growth ? '通常会話と同じ' : 'プロバイダーの既定モデル']);
    policy[key] = await ask(label, {
      choices, initial: policy[key], custom: true, clearable: !required,
      check: v => (!required && !v) || nonempty(v),
    });
  };
  return { ask, print, policy, secrets, field, secret, clearCredentials, toggle, model };
}
type Questions = ReturnType<typeof questions>;

async function configureAI(q: Questions, start: 'provider' | 'auth' = 'provider') {
  const { ask, policy, secrets, field, secret, clearCredentials } = q;
  const previous = { ...policy };
  const current = policy.AGENT_PROVIDER || 'copilot';
  const provider = start === 'auth' ? current : await ask('AI プロバイダー', { choices: providers, initial: current });
  policy.AGENT_PROVIDER = provider;
  let changed = provider !== current;
  const key = ({ copilot: 'GITHUB_TOKEN', claude: 'ANTHROPIC_API_KEY', codex: 'CODEX_API_KEY' } as Values)[provider];
  if (key) {
    const copilot = provider === 'copilot';
    const choices: Choice[] = [['cli', 'CLI でログイン'], ['key', copilot ? 'GitHub トークン' : 'API キー']];
    if (copilot) choices.push(['byok', '独自の接続先（BYOK）']);
    const auth = await ask('認証方式', { choices,
      initial: copilot && policy.COPILOT_PROVIDER_BASE_URL ? 'byok' : secrets[key] ? 'key' : 'cli' });
    if (auth === 'key') await secret(key, key);
    else delete secrets[key];
    if (auth === 'byok') {
      const url = await field('COPILOT_PROVIDER_BASE_URL', '接続先 URL', '', validUrl);
      const type = await ask('API 形式', {
        choices: ['openai', 'azure', 'anthropic'], initial: policy.COPILOT_PROVIDER_TYPE || 'openai',
      });
      policy.COPILOT_PROVIDER_TYPE = type;
      if (url !== previous.COPILOT_PROVIDER_BASE_URL || type !== (previous.COPILOT_PROVIDER_TYPE || 'openai')) {
        clearCredentials('COPILOT_PROVIDER_API_KEY');
        delete policy.COPILOT_PROVIDER_WIRE_API;
        changed = true;
      }
      await secret('COPILOT_PROVIDER_API_KEY', 'API キー（任意）', true);
    } else if (copilot) {
      if (previous.COPILOT_PROVIDER_BASE_URL) changed = true;
      delete policy.COPILOT_PROVIDER_BASE_URL;
      delete policy.COPILOT_PROVIDER_TYPE;
      delete policy.COPILOT_PROVIDER_WIRE_API;
      delete secrets.COPILOT_PROVIDER_API_KEY;
    }
  } else if (provider === 'acp') {
    const command = await field('ACP_COMMAND', 'ACP CLI の実行ファイル', '', nonempty);
    const args = await field('ACP_ARGS', '起動引数', '--acp');
    if (command !== previous.ACP_COMMAND || (args || '--acp') !== (previous.ACP_ARGS || '--acp')) {
      // Any ACP_ENV_* name can carry credentials for the previous executable.
      clearCredentials(...Object.keys(secrets).filter(k => k.startsWith('ACP_ENV_')));
      changed = true;
    }
    await secret('ACP_ENV_API_KEY', 'CLI に渡す API キー（任意）', true);
  } else {
    const command = await field('ANTIGRAVITY_COMMAND', 'Antigravity CLI の実行ファイル（空で自動検出）');
    if (command !== (previous.ANTIGRAVITY_COMMAND || '')) {
      clearCredentials('GEMINI_API_KEY', 'GOOGLE_API_KEY');
      changed = true;
    }
  }
  if (changed) {
    delete policy.AGENT_MODEL;
    delete policy.AGENT_REASONING_EFFORT;
    if (provider === 'copilot') delete policy.COPILOT_MODEL;
    if (!previous.GROWTH_CHAT_URL) delete policy.GROWTH_MODEL;
  }
  await configureModel(q);
}

async function configureModel({ policy, model, print }: Questions) {
  print('モデル候補はオフラインの例です。利用可否は契約や接続先によって異なります。');
  const byok = (policy.AGENT_PROVIDER || 'copilot') === 'copilot' && !!policy.COPILOT_PROVIDER_BASE_URL;
  const previousModel = policy.AGENT_MODEL;
  await model('モデル名', 'AGENT_MODEL', byok);
  if (byok && previousModel !== policy.AGENT_MODEL) delete policy.COPILOT_MODEL;
}

async function configureAdmins({ field, print }: Questions) {
  print('管理者を登録しない場合、/restart・/function・/schedule は使えず、サーバー共有のモデル変更や履歴クリアもできません。');
  print('Discord の承認依頼には Bot 以外の人なら誰でも回答できます。管理者を登録するとその人だけが承認できます。');
  await field('BOT_ADMIN_IDS', 'Bot 管理者の Discord ユーザー ID（任意、カンマ区切り）', '', ids);
}

async function configureResponse({ ask, policy, field }: Questions) {
  policy.RESPONSE_MODE = await ask('応答モード', {
    initial: policy.RESPONSE_MODE || 'mention',
    choices: [['mention', 'メンション・返信'], ['keyword', 'キーワード'], ['all', 'すべて'], ['off', '自動応答なし']],
  });
  if (policy.RESPONSE_MODE === 'keyword') await field('RESPONSE_KEYWORDS', 'キーワード（カンマ区切り）', '', nonempty);
}

async function configureScope({ ask, policy, print }: Questions) {
  print('server では、閲覧権限の異なるチャンネルでの会話も同じサーバー内の返答に使われます。');
  print('global では対象の全サーバーが履歴を共有し、閲覧制限のある会話も別のサーバーの返答に含まれることがあります。DM は共有しません。');
  policy.SESSION_SCOPE = await ask('会話履歴の共有範囲', {
    initial: policy.SESSION_SCOPE || sessionScope.options[0],
    choices: [['server', 'サーバー全体（server）'], ['channel', 'チャンネル・スレッドごと（channel）'], ['global', 'サーバー横断（global）']],
  });
}

async function configurePersonality({ ask, print }: Questions, oldPersonality: string, template?: string) {
  print('性格や回答形式には公開できる内容だけを入力してください。');
  const personalities: Choice[] = [['', template === undefined ? '親しみやすい（既定）' : '現在の設定を維持']];
  if (template && template !== oldPersonality) personalities.push([template, '初期設定に戻す（親しみやすい口調）']);
  const personality = await ask('性格と話し方', {
    choices: [
      ...personalities,
      ['丁寧で落ち着いた口調で、わかりやすく話します。', '丁寧で落ち着いた口調'],
      ['明るく元気な口調で、気軽に話しかけます。', '明るく元気な口調'],
      ['冷静で簡潔な口調で、要点を伝えます。', '冷静で簡潔な口調'],
    ],
    custom: true, check: v => v === template || v.length <= 2000,
  });
  if (!personality) return oldPersonality;
  return personality === template ? template : personality + '\n';
}

async function configureClarification(ask: Ask, config: ChatConfig) {
  const mode = await ask('不明点への対応', {
    choices: [['auto', 'AI に任せる'], ['ask', '先に質問して確認する'], ['suggest', '軽微な不明点は仮定して回答する']],
    initial: config.clarification ?? 'auto',
  });
  if (mode === 'auto') delete config.clarification;
  else config.clarification = mode === 'ask' ? 'ask' : 'suggest';
}

async function configureTools({ ask, policy }: Questions) {
  const functions = areFunctionManagementToolsEnabled(policy);
  const schedules = areScheduleManagementToolsEnabled(policy);
  const tools = await ask('管理ツール', {
    choices: [['both', '関数と定期タスク'], ['functions', '関数のみ'], ['schedules', '定期タスクのみ'], ['off', '両方とも無効']],
    initial: functions ? schedules ? 'both' : 'functions' : schedules ? 'schedules' : 'off',
  });
  policy.ENABLE_FUNCTION_TOOLS = tools === 'both' || tools === 'functions' ? '1' : '0';
  policy.ENABLE_SCHEDULE_TOOLS = tools === 'both' || tools === 'schedules' ? '1' : '0';
}

async function configureVoice({ ask, policy, secrets, secret, clearCredentials, print }: Questions) {
  const mode = await ask('ボイスチャット', {
    choices: [['off', '無効'], ['local', 'ローカル合成（Irodori-TTS v5、GPU・CPU 自動選択）'], ['api', '外部 API で合成（返答本文を送信）']],
    initial: policy.VOICE_ENABLED === '1' ? policy.VOICE_API_BASE_URL ? 'api' : 'local' : 'off',
  });
  policy.VOICE_ENABLED = mode === 'off' ? '0' : '1';
  if (mode === 'off') return;
  if (mode === 'local') {
    if (policy.VOICE_API_BASE_URL) print('保存時に外部音声合成の URL・キー・声の設定を解除します。');
    delete policy.VOICE_API_BASE_URL;
    delete policy.VOICE_API_VOICE;
    delete secrets.VOICE_API_KEY;
    return;
  }
  const url = await ask('音声合成 API のベース URL（末尾 /v1）', {
    initial: policy.VOICE_API_BASE_URL,
    check: value => {
      try { return !!voiceApiBaseUrl(value); }
      catch { return false; }
    },
  });
  const baseUrl = voiceApiBaseUrl(url);
  if (baseUrl !== policy.VOICE_API_BASE_URL) {
    clearCredentials('VOICE_API_KEY');
    delete policy.VOICE_API_VOICE;
  }
  policy.VOICE_API_BASE_URL = baseUrl;
  if (baseUrl.startsWith('http:')) print('HTTP では返答本文と API キーが暗号化されずに送信されます。');
  await secret('VOICE_API_KEY', '音声合成 API キー（任意）', true);
  policy.VOICE_API_VOICE = await ask('音声合成 API の声（custom は声の説明文、voice1〜voice3 は登録音声）', {
    choices: apiVoice.options, initial: policy.VOICE_API_VOICE ?? 'custom',
  });
}

async function configureGrowth(q: Questions) {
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

async function configureIndividualGrowth({ ask, policy, secrets, toggle, field, model, secret, clearCredentials }: Questions) {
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

async function configureSchedule({ ask, field, policy }: Questions) {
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

type MenuItem = [id: string, label: string, edit: () => Promise<void>];

async function editOne(ask: Ask, label: string, items: MenuItem[]) {
  const choices: Choice[] = items.map(([key, text]) => [key, text]);
  choices.push(['back', '確認へ戻る']);
  const selected = await ask(label, { choices, initial: 'back' });
  const item = items.find(([key]) => key === selected);
  if (item) await item[2]();
}

async function configureDetails(q: Questions, config: ChatConfig, editGit: (() => Promise<void>) | undefined,
  editGrowth: () => Promise<void>) {
  const { ask, policy, print } = q;
  const items: MenuItem[] = [];
  const provider = policy.AGENT_PROVIDER || 'copilot';
  if (['copilot', 'claude', 'codex'].includes(provider)) {
    items.push(['effort', '推論レベル', async () => {
      const efforts = ['low', 'medium', 'high', 'xhigh'];
      if (provider === 'codex') efforts.unshift('minimal');
      policy.AGENT_REASONING_EFFORT = await ask('推論レベル', {
        choices: [['', 'モデルの既定値'], ...efforts], initial: policy.AGENT_REASONING_EFFORT, clearable: true,
      });
    }]);
  }
  items.push(['language', '回答の言語', async () => {
    config.language = await ask('回答の言語', {
      choices: languages, initial: config.language, custom: true, check: v => nonempty(v) && v.length <= 40,
    });
  }], ['style', '回答形式', async () => {
    print('回答形式には公開できる内容だけを入力してください。');
    config.replyStyle = await ask('回答形式', {
      choices: [['natural', '自然な文章'], ...styles],
      initial: config.replyStyle, custom: true, check: v => nonempty(v) && v.length <= 160,
    });
  }], ['approval', 'ツールの自動承認', async () => {
    print('Kaede に届く承認依頼が対象です。プロバイダー独自の権限設定も確認してください。');
    policy.PERMISSION_AUTO_APPROVE = await ask('自動承認する種類', {
      choices: [['', 'すべて手動で確認'], ['read', '読み取りのみ'], ['*', 'すべて自動承認']],
      initial: policy.PERMISSION_AUTO_APPROVE ?? '*', custom: true, clearable: true,
    });
  }]);
  if (editGit) items.push(['git', 'ローカル Git', editGit]);
  if (growthEnabled(policy)) {
    items.push(['growth', '成長の個別設定（管理者・AI・自主練習・自己改修・GitHub）', editGrowth],
      ['schedule', '成長の実行条件（時刻・目標・上限）', () => configureSchedule(q)]);
  }
  await editOne(ask, '詳細設定', items);
}

function preview(print: ConsoleIO['print'], id: string, policy: Values, config: ChatConfig, git: boolean, existingGit: boolean) {
  const approval = policy.PERMISSION_AUTO_APPROVE;
  const auto = approval === '' ? 'なし（手動）' : approval === undefined || approval === '*' || approval === 'all' ? 'すべて' : '一部';
  // Never echo arbitrary text from the workspace, including damaged settings.
  const language = languages.find(([code]) => code === config.language)?.[1] ?? '個別指定';
  const style = config.replyStyle === 'natural' ? '自然な文章' : styles.includes(config.replyStyle) ? config.replyStyle : '個別指定';
  print('【保存内容の確認】');
  print('Bot　' + id + ' / ' + (policy.AGENT_PROVIDER || 'copilot') + ' / モデル ' + displayValue(policy.AGENT_MODEL || '既定') +
    ' / 推論 ' + displayValue(policy.AGENT_REASONING_EFFORT || '既定'));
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
  if (policy.VOICE_ENABLED === '1') print('音声モデルの準備は npm run voice:setup' + (policy.VOICE_API_BASE_URL ? ' -- --asr-only' : ''));
}

async function selectBot(ask: Ask, bots: string[]) {
  const selected = bots.length ? await ask('操作を選択してください', {
    choices: [
      [':new', '新しい Bot を作成'],
      ...bots.map((id): Choice => [id, id + ' を設定']),
      [':exit', '終了'],
    ],
    initial: ':new',
  }) : ':new';
  if (selected === ':exit') throw new Cancelled();
  if (selected !== ':new') return { id: selected, editing: true };
  const id = await ask('Bot 名（英数字、_、-）', { check: validName });
  return { id, editing: false };
}

function existingSettings(p: Paths) {
  if (!existsSync(safePath(p.work))) {
    throw new OperatorError('ワークスペースが見つかりません。保存先やバックアップを確認してください。');
  }
  try { return readSettings(p.state); }
  catch (error) {
    if (error instanceof OperatorError) throw error;
    throw new OperatorError('既存の設定を読み込めません。policy.json と .env を確認するか、バックアップから復元してください。');
  }
}

export async function configure(io: ConsoleIO, root: string, name?: string) {
  // Keep the menu and each bot's original revision stable when :back replays answers.
  const bots = listBots(root);
  const revisions = new Map<string, () => void>();
  // Replaying a draft with :back must not repeat a Discord request.
  const owners = new Map<string, string>();
  return dialog(io, async (ask, print) => {
    if (name === undefined) print('【Kaede セットアップ】');
    const { id, editing } = name === undefined ? await selectBot(ask, bots) : { id: name, editing: bots.includes(name) };
    const p = locations(root, id);
    const warning = managementWarning(root, id);
    if (warning) throw new OperatorError(warning);
    let checkSettings = revisions.get(id);
    if (editing) {
      if (checkSettings) checkSettings();
      else {
        checkSettings = watchSettings(p);
        revisions.set(id, checkSettings);
      }
    } else {
      if (bots.includes(id)) throw new OperatorError('同名の Bot が既にあります。再設定するには npm run setup -- ' + id);
      if (existsSync(safePath(p.work)) || existsSync(safePath(p.state))) {
        throw new OperatorError('保存先が既にあります。上書きせず中止しました。既存の設定やバックアップを確認してください。');
      }
      if (name !== undefined && !await yesNo(ask, id + ' を新規作成しますか')) throw new Cancelled();
    }
    const { policy, secrets }: { policy: Values; secrets: Values } = editing
      ? existingSettings(p) : { policy: { AGENT_PROVIDER: 'codex', PERMISSION_AUTO_APPROVE: '' }, secrets: {} };
    const previous = { ...policy };
    const previousSecrets = { ...secrets };
    const chat = readConversation(editing ? p.work : p.template);
    const repairs: string[] = [];
    for (const { file, kind, detail } of chat.issues) {
      const message = file + '　' + detail;
      if (!editing) throw new OperatorError('テンプレートを確認してください。' + message);
      if (file === 'AGENTS.md' || file === 'prompts/chat.md') {
        print('⚠️ ' + message + '。このファイルは変更しません。');
      } else {
        if (kind === 'unsafe') throw new OperatorError(message);
        print('⚠️ ' + message + '。保存時に修復し、既存の原本はワークスペース外に退避します。');
        repairs.push(file);
      }
    }
    const fallback = repairs.length ? readConversation(p.template) : chat;
    if (!fallback.config || fallback.personality === undefined) throw new OperatorError('会話設定のテンプレートを確認してください。');
    const values = chat.decoded && typeof chat.decoded === 'object' ? chat.decoded as Record<string, unknown> : {};
    const config = chat.config ?? {
      language: chatSettings.shape.language.safeParse(values.language).data ?? fallback.config.language,
      replyStyle: chatSettings.shape.replyStyle.safeParse(values.replyStyle).data ?? fallback.config.replyStyle,
      clarification: chatSettings.shape.clarification.safeParse(values.clarification).data ?? fallback.config.clarification,
    };
    let personality = chat.personality ?? fallback.personality;
    const originalConfig = { ...config };
    const existingGit = editing && existsSync(safePath(path.join(p.work, '.git')));
    let localGit = !editing;
    let growthEdited = false;
    let inheritAdmins = false;
    const needsGit = () => loadGrowthConfig(policy).source;
    const q = questions(ask, print, policy, secrets);
    const token = async () => {
      const application = editing ? '既存のアプリケーションを選択' : '新しいアプリケーション';
      if (!editing) print('Discord アプリの所有者を Bot 管理者に自動登録します。');
      print(`トークンの発行先（${application} → Bot → Token）`);
      print('https://discord.com/developers/applications');
      const previousToken = secrets.DISCORD_BOT_TOKEN;
      await q.secret('DISCORD_BOT_TOKEN', 'Discord Bot トークン');
      const current = secrets.DISCORD_BOT_TOKEN;
      if (editing || previousToken === current) return;
      const owner = owners.get(current) ?? await discordOwnerId(current);
      owners.set(current, owner);
      policy.BOT_ADMIN_IDS = owner;
      const previousOwner = owners.get(previousToken);
      if (inheritAdmins || (previousOwner && policy.GROWTH_ADMIN_IDS === previousOwner)) policy.GROWTH_ADMIN_IDS = owner;
    };
    const admins = async () => {
      await configureAdmins(q);
      if (inheritAdmins) policy.GROWTH_ADMIN_IDS = policy.BOT_ADMIN_IDS;
    };
    const editPersonality = async () => {
      const template = editing ? readConversation(p.template).personality ?? '' : fallback.personality;
      personality = await configurePersonality(q, personality, editing || personality !== template ? template : undefined);
    };
    const growth = async () => {
      const hasAdminSetting = policy.GROWTH_ADMIN_IDS !== undefined;
      const preset = await configureGrowth(q);
      if (preset === 'custom') inheritAdmins = false;
      else if (!hasAdminSetting && preset && preset !== 'off') inheritAdmins = true;
      growthEdited = true;
    };
    const details = () => configureDetails(q, config, existingGit || needsGit() ? undefined : async () => {
      localGit = await yesNo(ask, 'ワークスペース専用の Git 履歴をローカルに作成', localGit);
    }, async () => {
      await configureIndividualGrowth(q);
      growthEdited = true;
      inheritAdmins = false;
    });

    const selection = editing && !repairs.length ? await ask('変更する項目', {
      choices: [['all', '基本設定をすべて確認'], ...sections], initial: 'all',
    }) : 'all';
    const all = selection === 'all';
    if (all || selection === 'ai') {
      if (all) print('【1/4 AI】');
      await configureAI(q);
    }
    if (all || selection === 'discord') {
      if (all) print('【2/4 Discord】');
      await token();
      await configureResponse(q);
      await configureScope(q);
    }
    if (all || selection === 'chat') {
      if (all) print('【3/4 会話スタイル】');
      await editPersonality();
      await configureClarification(ask, config);
    }
    if (all) print('【4/4 機能】');
    if (all || selection === 'tools') await configureTools(q);
    if (all || selection === 'voice') await configureVoice(q);
    if (all || selection === 'growth') await growth();
    if (selection === 'details') await details();

    // Keep all edits in this draft. :back rebuilds it by replaying the same actions.
    for (;;) {
      const required = needsGit() && growthEdited;
      const git = !existingGit && (localGit || required);
      validatePolicy(policy);
      preview(print, id, policy, config, git, existingGit);
      if (git && required) print('自己改修にはローカル Git の履歴が必要です。');
      if (git && !editing) print('性格・会話設定を含む初期ファイルをコミットします。GitHub への接続・送信は行いません。');
      const action = await ask('保存前の操作', {
        choices: [['y', '保存する'], ['edit', '項目を選んで修正する'], ['details', '詳細設定を編集する'], ['n', '中止する']],
        initial: 'n',
      });
      if (action === 'n') throw new Cancelled();
      if (action === 'y') {
        return {
          p, policy, previous: editing ? previous : undefined, secrets, config, personality, git, repairs, checkSettings,
          saveChat: !editing || repairs.length > 0 || !isDeepStrictEqual(config, originalConfig) || personality !== chat.personality,
          savePolicy: !editing || !isDeepStrictEqual(previous, policy),
          saveSecrets: !editing || !isDeepStrictEqual(previousSecrets, { ...secrets }),
        };
      }
      if (action === 'details') await details();
      else await editOne(ask, '修正する項目', [
        ['ai', 'AI プロバイダーと接続設定', () => configureAI(q)],
        ['auth', '認証・接続設定', () => configureAI(q, 'auth')],
        ['model', 'モデル名', () => configureModel(q)],
        ['token', 'Discord Bot トークン', token],
        ['admin', 'Bot 管理者', admins],
        ['mode', '応答モード', () => configureResponse(q)],
        ['scope', '会話履歴の共有範囲', () => configureScope(q)],
        ['personality', '性格と話し方', editPersonality],
        ['clarification', '不明点への対応', () => configureClarification(ask, config)],
        ['tools', '管理ツール', () => configureTools(q)],
        ['voice', 'ボイスチャット', () => configureVoice(q)],
        ['growth', '成長機能の利用レベル', growth],
      ]);
    }
  });
}
