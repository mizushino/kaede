import { ChannelType, type Guild } from 'discord.js';
import type { Agent } from '../../core/bot.js';
import type { IncomingMessage } from '../../core/messages.js';
import type { SlashCommandHandler } from '../../core/tool_contract.js';
import type { VoiceInvitation } from '../messages.js';
import { currentModel, setSessionModel } from './model.js';
import { describeScope } from './scope.js';
import { sessionAccess } from './session.js';
import { manageVoice } from './voice.js';
import type { Commands } from './types.js';

// A real Discord input binds the caller, guild, session and optional invitation.
// None of these can be supplied by the model or recovered from chat history.
export function commandForConversation(ctx: Commands, guild: Guild | undefined,
  input: IncomingMessage & { requesterId: string }, agent: Agent, invitation?: VoiceInvitation): SlashCommandHandler | undefined {
  if (!guild || (input.kind && input.kind !== 'voice')) return;
  const { channelId, requesterId } = input;
  const location = { guildId: guild.id, channelId };
  let joining: ReturnType<SlashCommandHandler> | undefined;
  let listing: Promise<string[]> | undefined;
  const modelIds = () => listing ??= ctx.models().then(({ models }) => models.map(model => model.id));

  const join = async (voice: NonNullable<Commands['voice']>, signal: AbortSignal) => {
    if (!invitation) return { message: '通話に呼ぶには、チャットでこの Bot をメンションしてください。' };
    const result = invitation.channelId
      ? await voice.joinFromInvitation(guild, requesterId, invitation.channelId, signal)
      : { message: '先に通常のボイスチャンネルに参加してください。', delivered: false };
    if (!signal.aborted) await invitation.react(result.delivered ? '🎙️' : '❌').catch(() => {});
    return result;
  };

  return async (args, signal) => {
    signal.throwIfAborted();
    input.voice?.signal.throwIfAborted();
    // A guessed ID can prevent all subsequent requests in a shared session.
    // Check the provider's choices before resolving permissions and scope.
    if (args.command === '/model set' && args.model_id && args.model_id !== agent.model && args.model_id !== ctx.model) {
      const ids = await modelIds();
      signal.throwIfAborted();
      input.voice?.signal.throwIfAborted();
      if (!ids.includes(args.model_id)) {
        return { message: '一覧にないモデルです。/model list で ID を確認してください。設定は変更していません。' };
      }
    }
    const member = guild.members.cache.get(requesterId);
    if (!member || member.user.bot || !guild.available) return { message: '依頼者のサーバー参加状況を確認できません。' };
    const actor = { user: member.user, memberPermissions: member.permissionsIn(channelId) };
    const scope = ctx.sessionScope(location);
    switch (args.command) {
      case '/scope': return { message: describeScope(scope) };
      case '/model get': return { message: currentModel(ctx.providerType, agent) };
      case '/model list': return { message: (await modelIds()).join('\n') || 'モデル一覧を取得できませんでした。' };
      case '/model set': {
        if (ctx.current(location) !== agent) return { message: '会話の共有範囲が変わりました。もう一度依頼してください。' };
        const access = sessionAccess(scope, actor);
        if (access.error !== undefined) return { message: access.error };
        return { message: await setSessionModel(ctx.providerType, async () => agent, access.target, args.model_id, args.effort, signal) };
      }
    }
    const voice = ctx.voice;
    if (!voice) return { message: 'この Bot のボイスチャットは無効です。' };
    switch (args.command) {
      case '/voice join': return joining ??= join(voice, signal);
      case '/voice status': {
        const channel = guild.voiceStates.cache.get(requesterId)?.channel;
        const status = channel?.type === ChannelType.GuildVoice ? voice.status(channel, requesterId) : '';
        return { message: [voice.settingsSummary(guild.id, false), status].filter(Boolean).join('\n') };
      }
      case '/voice set': return { message: manageVoice(voice, guild.id, actor, 'set', args.voice) };
      case '/voice volume': return { message: manageVoice(voice, guild.id, actor, 'volume', args.percent) };
      case '/voice leave': return { message: manageVoice(voice, guild.id, actor, 'leave') };
    }
  };
}
