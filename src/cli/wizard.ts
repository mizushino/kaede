import { existsSync } from 'node:fs';
import path from 'node:path';
import { validate as validCron } from 'node-cron';
import { apiVoice, providers, sessionScope, validatePolicy, voiceApiBaseUrl } from '../core/config.js';
import { chatSettings, readConversation } from '../core/customization.js';
import { modelChoices } from '../core/model_choices.js';
import { acceptanceRules } from '../growth/review.js';
import { Cancelled, dialog, OperatorError, yesNo, type Choice, type ConsoleIO } from './dialog.js';
import { locations, managementWarning, readSettings, safePath, validName, watchSettings, type Values } from './files.js';

const enabled = (value: string) => /^(1|yes|true|on|enabled)$/i.test(value);
const nonempty = (value: string) => !!value && !/[\x00-\x1f\x7f]/.test(value);
const ids = (value: string) => !value || /^\d{1,20}(,\s*\d{1,20})*$/.test(value);
const validUrl = (value: string) => {
  try {
    const url = new URL(value);
    return !url.username && !url.password && ['http:', 'https:'].includes(url.protocol);
  } catch { return false; }
};

export function featureSummary(policy: NodeJS.ProcessEnv) {
  const on = (key: string, fallback = '0') => enabled(policy[key] || fallback);
  const growth = on('GROWTH_ENABLED');
  return [
    on('ENABLE_FUNCTION_TOOLS', '1') && '関数',
    on('ENABLE_SCHEDULE_TOOLS', '1') && 'スケジュール',
    on('VOICE_ENABLED') && (policy.VOICE_API_BASE_URL ? 'ボイスチャット（外部音声合成）' : 'ボイスチャット（Irodori-TTS v5 GPU・CPU 自動選択）'),
    growth && 'GROWTH',
    growth && on('GROWTH_CURIOSITY_ENABLED', '1') && '好奇心',
    growth && on('GROWTH_CURIOSITY_ENABLED', '1') && on('GROWTH_TRAINING_ENABLED', '1') &&
      on('GROWTH_REFLECT_WITH_AI', '1') && '自主練習',
    growth && on('GROWTH_SOURCE_ENABLED') && '自己改修',
    growth && on('GROWTH_SOURCE_ENABLED') && on('GROWTH_AUTO_APPLY') && '自動採用',
    on('GROWTH_PUSH') && '自動push',
  ].filter(Boolean).join('、') || 'なし';
}

export async function configure(io: ConsoleIO, root: string, name: string | undefined, setup: boolean) {
  // :back replays earlier answers. Keep the original revision across replays.
  let checkSettings: (() => void) | undefined;
  return dialog(io, async ask => {
    const id = name ?? await ask('Bot 名（英数字、_、-）', { check: validName });
    const p = locations(root, id);
    const warning = managementWarning(root, id);
    if (warning) throw new OperatorError(warning);
    if (setup) {
      if (checkSettings) checkSettings();
      else checkSettings = watchSettings(p);
    }
    const exists = existsSync(safePath(path.join(p.state, 'policy.json')));
    if (setup && !exists) throw new OperatorError('対象の設定がありません。npm run init で作成してください。');
    if (!setup && (exists || existsSync(safePath(p.work)) || existsSync(safePath(p.state)))) {
      throw new OperatorError('同名の Bot または保存先が既にあります。別の名前を指定してください。');
    }
    const base = setup ? p.work : p.template;
    const { policy, secrets }: { policy: Values; secrets: Values } = setup
      ? readSettings(p.state) : { policy: {}, secrets: {} };
    const previous = { ...policy };
    const clearCredentials = (...keys: string[]) => {
      if (keys.some(key => secrets[key])) io.print('接続先を変更したため、以前の認証情報は引き継ぎません。');
      for (const key of keys) delete secrets[key];
    };
    const chat = readConversation(base);
    const repairs: string[] = [];
    for (const { file, kind, detail } of chat.issues) {
      const message = file + '　' + detail;
      if (!setup) throw new OperatorError('テンプレートを確認してください。' + message);
      if (file === 'AGENTS.md' || file === 'prompts/chat.md') {
        io.print('⚠️ ' + message + '。このファイルは変更しません。');
      } else {
        if (kind === 'unsafe') throw new OperatorError(message);
        io.print('⚠️ ' + message + '。保存時に修復し、既存の原本はワークスペース外に退避します。');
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
    const oldPersonality = chat.personality ?? fallback.personality;
    const field = async (key: string, label: string, fallback = '', check?: (value: string) => boolean) =>
      policy[key] = await ask(label, { initial: policy[key] ?? fallback, check, clearable: !check || check === ids || key === 'GROWTH_REPOSITORY' });
    const choose = async (key: string, label: string, choices: string[]) =>
      policy[key] = await ask(label, { choices, initial: policy[key] || choices[0] });
    const secret = async (key: string, label: string, optional = false) => {
      const value = await ask(label, { initial: secrets[key], hidden: true, clearable: optional,
        check: v => (!v && optional) || nonempty(v) });
      if (value) secrets[key] = value;
      else delete secrets[key];
    };
    const toggle = async (key: string, label: string, fallback = false) => {
      const value = await yesNo(ask, label, policy[key] === undefined ? fallback : enabled(policy[key]));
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

    const provider = await choose('AGENT_PROVIDER', 'AI プロバイダー', [...providers]);
    let changed = provider !== (previous.AGENT_PROVIDER || 'copilot');
    const key = ({ copilot: 'GITHUB_TOKEN', claude: 'ANTHROPIC_API_KEY', codex: 'CODEX_API_KEY' } as Values)[provider];
    let byok = false;
    if (key) {
      const copilot = provider === 'copilot';
      const auth = await ask('認証方式', { choices: copilot ? ['cli', 'key', 'byok'] : ['cli', 'key'],
        initial: copilot && policy.COPILOT_PROVIDER_BASE_URL ? 'byok' : secrets[key] ? 'key' : 'cli' });
      if (auth === 'key') await secret(key, key);
      else delete secrets[key];
      byok = auth === 'byok';
      if (byok) {
        const url = await field('COPILOT_PROVIDER_BASE_URL', '接続先 URL', '', validUrl);
        const type = await choose('COPILOT_PROVIDER_TYPE', 'API 形式', ['openai', 'azure', 'anthropic']);
        if (url !== previous.COPILOT_PROVIDER_BASE_URL || type !== (previous.COPILOT_PROVIDER_TYPE || 'openai')) {
          clearCredentials('COPILOT_PROVIDER_API_KEY');
          changed = true;
        }
        await secret('COPILOT_PROVIDER_API_KEY', 'API キー（任意）', true);
      } else if (copilot) {
        if (previous.COPILOT_PROVIDER_BASE_URL) changed = true;
        delete policy.COPILOT_PROVIDER_BASE_URL;
        delete policy.COPILOT_PROVIDER_TYPE;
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
    await model('モデル名', 'AGENT_MODEL', byok);
    await secret('DISCORD_BOT_TOKEN', 'Discord Bot トークン');
    const mode = await choose('RESPONSE_MODE', '応答モード', ['mention', 'keyword', 'all', 'off']);
    if (mode === 'keyword') await field('RESPONSE_KEYWORDS', 'キーワード（カンマ区切り）', '', nonempty);
    io.print('server では、閲覧権限の異なるチャンネルでの会話も同じサーバー内の返答に使われます。');
    io.print('channel では、チャンネルやスレッドごとに参加者が履歴を共有します。');
    io.print('global では、この Bot で global を使う全サーバーが履歴を共有します。');
    io.print('閲覧制限のある会話も別のサーバーの返答に含まれることがあります。DM は共有しません。');
    await choose('SESSION_SCOPE', '会話履歴の共有範囲', sessionScope.options);
    const personality = await ask('性格と話し方（公開可能な内容のみ、空で維持）', { check: v => v.length <= 2000 });
    config.language = await ask('回答の言語', { initial: config.language, hidden: setup, check: v => nonempty(v) && v.length <= 40 });
    config.replyStyle = await ask('回答形式', { initial: config.replyStyle, hidden: setup, check: v => nonempty(v) && v.length <= 160 });
    if (repairs.includes('config.json')) {
      const mode = await ask('不明点への対応（ask は先に質問、suggest は軽微なら仮定して回答）', {
        choices: ['auto', 'ask', 'suggest'], initial: config.clarification ?? 'auto',
      });
      config.clarification = mode === 'ask' || mode === 'suggest' ? mode : undefined;
    }
    await toggle('ENABLE_FUNCTION_TOOLS', '関数管理を有効化', true);
    await toggle('ENABLE_SCHEDULE_TOOLS', '定期タスク管理を有効化', true);
    let source = false;
    if (await toggle('GROWTH_ENABLED', 'GROWTH を有効化（全サーバーの応答対象の会話を自動学習・期限なしで保存）')) {
      const curious = await toggle('GROWTH_CURIOSITY_ENABLED', '好奇心による提案と目標設定', true);
      const ai = await ask('振り返り用 AI（対象の会話本文を自動送信。chat は通常会話の認証、custom は専用 URL、local は AI 送信なし）', {
        choices: ['chat', 'custom', 'local'],
        initial: policy.GROWTH_REFLECT_WITH_AI === '0' ? 'local' : policy.GROWTH_CHAT_URL ? 'custom' : 'chat',
      });
      policy.GROWTH_REFLECT_WITH_AI = ai === 'local' ? '0' : '1';
      if (ai === 'custom') {
        const url = await field('GROWTH_CHAT_URL', '振り返り先 URL（対象の会話本文を送信）', '', validUrl);
        if (url !== previous.GROWTH_CHAT_URL) {
          clearCredentials('GROWTH_API_KEY');
          delete policy.GROWTH_MODEL;
        }
        await model('専用モデル名', 'GROWTH_MODEL', true);
        await secret('GROWTH_API_KEY', '専用 API キー（任意）', true);
      } else {
        delete policy.GROWTH_CHAT_URL;
        delete secrets.GROWTH_API_KEY;
        if (previous.GROWTH_CHAT_URL) delete policy.GROWTH_MODEL;
        if (ai === 'chat') await model('振り返り用モデル', 'GROWTH_MODEL');
      }
      if (curious && ai !== 'local') await toggle('GROWTH_TRAINING_ENABLED', '毎日自主練習する（会話がない日も AI を利用）', true);
      source = await toggle('GROWTH_SOURCE_ENABLED', '自己改修（コミットしたファイルを AI に送信）');
      if (source) {
        if (await toggle('GROWTH_AUTO_APPLY', '検証済み変更の自動採用')) {
          await field('GROWTH_ACCEPTANCE_JSON', 'ファイルごとの合格条件（JSON）', '', value => {
            try { return Object.keys(acceptanceRules({ GROWTH_ACCEPTANCE_JSON: value })).length > 0; }
            catch { return false; }
          });
        }
        await field('GROWTH_REPOSITORY', '非公開 GitHub 連携先（owner/repo、空で未設定、接続は別途実行）', '',
          value => !value || (/^[a-z\d-]+\/[a-z\d][\w.-]*$/i.test(value) && !/\.git$/i.test(value) && value.toLowerCase() !== 'mizushino/kaede'));
        if (policy.GROWTH_REPOSITORY) await toggle('GROWTH_PUSH', '接続後にコミット履歴を自動送信');
        else policy.GROWTH_PUSH = '0';
      }
    }
    await field('BOT_ADMIN_IDS', 'Bot 管理者の Discord ユーザー ID（カンマ区切り）', '', ids);
    if (policy.GROWTH_ENABLED === '1') {
      await field('GROWTH_ADMIN_IDS', 'GROWTH 管理者の Discord ユーザー ID（カンマ区切り）', policy.BOT_ADMIN_IDS, ids);
    }
    const existingGit = setup && existsSync(safePath(path.join(p.work, '.git')));
    const git = !existingGit && (source || await yesNo(ask, 'ワークスペース専用の Git 履歴をローカルに作成', !setup));
    policy.PERMISSION_AUTO_APPROVE ??= '';
    if (await yesNo(ask, '詳細設定を編集')) {
      if (await toggle('VOICE_ENABLED', 'ボイスチャットを有効化（音声モデルの準備が必要）')) {
        const url = await ask('音声合成 API のベース URL（返答本文を送信、末尾 /v1、未設定ならローカルで Irodori-TTS v5 の GPU・CPU を自動選択）', {
          initial: previous.VOICE_API_BASE_URL, clearable: true,
          check: value => {
            try { return !value || !!voiceApiBaseUrl(value); }
            catch { return false; }
          },
        });
        const baseUrl = url ? voiceApiBaseUrl(url) : undefined;
        if (baseUrl !== previous.VOICE_API_BASE_URL) clearCredentials('VOICE_API_KEY');
        if (baseUrl) {
          policy.VOICE_API_BASE_URL = baseUrl;
          if (baseUrl.startsWith('http:')) io.print('HTTP では返答本文と API キーが暗号化されずに送信されます。');
          await secret('VOICE_API_KEY', '音声合成 API キー（任意）', true);
          policy.VOICE_API_VOICE = await ask('音声合成 API の声（custom は声の説明文、voice1〜voice3 は登録音声）', {
            choices: apiVoice.options,
            initial: baseUrl === previous.VOICE_API_BASE_URL ? previous.VOICE_API_VOICE ?? 'custom' : 'custom',
          });
        } else {
          delete policy.VOICE_API_BASE_URL;
          delete policy.VOICE_API_VOICE;
          delete secrets.VOICE_API_KEY;
        }
      }
      await field('PERMISSION_AUTO_APPROVE', '自動承認する種類（空で手動、* ですべて許可）');
      await field('AGENT_REASONING_EFFORT', '推論レベル（空で既定）');
      if (policy.GROWTH_ENABLED === '1') {
        await field('GROWTH_CRON', '実行時刻（cron または off）', '0 3 * * *', v => v === 'off' || validCron(v));
        await field('GROWTH_TIMEZONE', 'タイムゾーン', 'Asia/Tokyo', v => {
          try { new Intl.DateTimeFormat('ja', { timeZone: v }); return true; } catch { return false; }
        });
        await field('GROWTH_OBJECTIVES', '管理者の成長目標');
        for (const [key, label, initial, max = 1_000_000_000] of [
          ['GROWTH_MAX_EXPERIMENTS', '1 日の実験数', 6],
          ['GROWTH_MAX_COMMITS_PER_DAY', '1 日のコミット数', 3],
          ['GROWTH_MAX_RUNTIME_MINUTES', '1 回の処理時間（分）', 30, 1440],
          ['GROWTH_MAX_RETRIES', '一時障害の追加試行回数', 2, 5],
        ] as const) {
          await field(key, label, String(initial), v => /^\d+$/.test(v) && Number(v) <= max);
        }
      }
    }
    validatePolicy(policy);
    io.print('Bot ' + id + ' / ' + provider + ' / ' + mode + ' / ' + policy.SESSION_SCOPE);
    io.print('workspace/' + id + ' / Git ' + (git || existingGit ? 'あり' : 'なし') + ' / ' + featureSummary(policy));
    if (policy.VOICE_ENABLED === '1') io.print('音声モデルの準備は npm run voice:setup' + (policy.VOICE_API_BASE_URL ? ' -- --asr-only' : ''));
    if (!await yesNo(ask, '設定を保存しますか')) throw new Cancelled();
    return { p, policy, previous: setup ? previous : undefined, secrets, config, personality: personality ? personality + '\n' : oldPersonality, git, repairs, checkSettings };
  });
}
