import { existsSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { hasDiscordToken, listBots, validatePolicy } from '../core/config.js';
import { readConversation } from '../core/customization.js';
import { loadGrowthConfig } from '../growth/runner.js';
import { Cancelled, dialog, OperatorError, yesNo, type Ask, type Choice, type ConsoleIO } from './dialog.js';
import { locations, managementWarning, readSettings, safePath, validName, watchSettings, type Paths, type Values } from './files.js';
import { configureAI, configureModel } from './setup/ai.js';
import { configureClarification, configurePersonality, readChatDraft } from './setup/chat.js';
import { configureDetails, configureTools, editOne } from './setup/details.js';
import { configureAdmins, configureResponse, configureScope, configureToken } from './setup/discord.js';
import { questions } from './setup/fields.js';
import { configureGrowth, configureIndividualGrowth } from './setup/growth.js';
import { preview } from './setup/preview.js';
import { configureVoice } from './setup/voice.js';

const sections = [
  ['ai', 'AI と認証'], ['discord', 'Discord'], ['chat', '会話スタイル'],
  ['tools', '管理ツール'], ['voice', 'ボイスチャット'], ['growth', '成長'], ['details', '詳細設定'],
] as const;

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
    const chat = readChatDraft(p, editing, print);
    const { config, repairs } = chat;
    let personality = chat.personality;
    const originalConfig = { ...config };
    const existingGit = editing && existsSync(safePath(path.join(p.work, '.git')));
    let localGit = !editing;
    let growthEdited = false;
    let inheritAdmins = false;
    const needsGit = () => loadGrowthConfig(policy).source;
    const q = questions(ask, print, policy, secrets);
    const token = () => configureToken(q, editing, owners, inheritAdmins);
    const admins = async () => {
      await configureAdmins(q);
      if (inheritAdmins) policy.GROWTH_ADMIN_IDS = policy.BOT_ADMIN_IDS;
    };
    const editPersonality = async () => {
      const template = editing ? readConversation(p.template).personality ?? '' : chat.personality;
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
    if (!hasDiscordToken(secrets.DISCORD_BOT_TOKEN)) {
      print('既存の Discord Bot トークンが未設定です。保存前に入力してください。');
      await token();
    }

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
