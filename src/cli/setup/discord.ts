import { hasDiscordToken, sessionScope } from '../../core/config.js';
import { discordOwnerId } from '../discord_owner.js';
import { ids, nonempty, type Questions } from './fields.js';

export async function configureToken(q: Questions, editing: boolean, owners: Map<string, string>, inheritAdmins: boolean) {
  const { print, policy, secrets } = q;
  const application = editing ? '既存のアプリケーションを選択' : '新しいアプリケーション';
  if (!editing) print('Discord アプリの所有者を Bot 管理者に自動登録します。');
  print(`トークンの発行先（${application} → Bot → Token）`);
  print('https://discord.com/developers/applications');
  const previousToken = secrets.DISCORD_BOT_TOKEN;
  await q.secret('DISCORD_BOT_TOKEN', 'Discord Bot トークン', false, hasDiscordToken);
  const current = secrets.DISCORD_BOT_TOKEN;
  if (editing || previousToken === current) return;
  const owner = owners.get(current) ?? await discordOwnerId(current);
  owners.set(current, owner);
  policy.BOT_ADMIN_IDS = owner;
  const previousOwner = owners.get(previousToken);
  if (inheritAdmins || (previousOwner && policy.GROWTH_ADMIN_IDS === previousOwner)) policy.GROWTH_ADMIN_IDS = owner;
}

export async function configureAdmins({ field, print }: Questions) {
  print('管理者を登録しない場合、/restart・/function・/schedule は使えず、サーバー共有のモデル変更や履歴クリアもできません。');
  print('Discord の承認依頼には Bot 以外の人なら誰でも回答できます。管理者を登録するとその人だけが承認できます。');
  await field('BOT_ADMIN_IDS', 'Bot 管理者の Discord ユーザー ID（任意、カンマ区切り）', '', ids);
}

export async function configureResponse({ ask, policy, field }: Questions) {
  policy.RESPONSE_MODE = await ask('応答モード', {
    initial: policy.RESPONSE_MODE || 'mention',
    choices: [['mention', 'メンション・返信'], ['keyword', 'キーワード'], ['all', 'すべて'], ['off', '自動応答なし']],
  });
  if (policy.RESPONSE_MODE === 'keyword') await field('RESPONSE_KEYWORDS', 'キーワード（カンマ区切り）', '', nonempty);
}

export async function configureScope({ ask, policy, print }: Questions) {
  print('server では、閲覧権限の異なるチャンネルでの会話も同じサーバー内の返答に使われます。');
  print('global では対象の全サーバーが履歴を共有し、閲覧制限のある会話も別のサーバーの返答に含まれることがあります。DM は共有しません。');
  policy.SESSION_SCOPE = await ask('会話履歴の共有範囲', {
    initial: policy.SESSION_SCOPE || sessionScope.options[0],
    choices: [['server', 'サーバー全体（server）'], ['channel', 'チャンネル・スレッドごと（channel）'], ['global', 'サーバー横断（global）']],
  });
}
