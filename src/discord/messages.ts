import { consumeQuestionReply } from './questions.js';
import { receiveAttachments } from '../security/attachments.js';
import { MessageType, PermissionFlagsBits, type Message } from 'discord.js';
import type { Agent } from '../core/bot.js';
import type { IncomingMessage } from '../core/messages.js';
import type { GrowthChannels, GrowthStore } from '../growth/store.js';
import { logger } from '../core/logger.js';
import { canManageChannel } from '../security/admin.js';
import type { ResponseFilter } from './response_filter.js';
import type { VoiceChat } from './voice/chat.js';
import type { SlashCommandHandler } from '../core/tool_contract.js';

export interface VoiceInvitation {
  channelId?: string | null;
  react(emoji: string): Promise<unknown>;
}

export interface MessageContext {
  filter: ResponseFilter;
  voice?: Pick<VoiceChat, 'textHandler'>;
  commandFor?(guildId: string, message: IncomingMessage & { requesterId: string }, agent: Agent, invitation?: VoiceInvitation): SlashCommandHandler | undefined;
  model: string;
  temp: string;
  growth?: GrowthChannels;
  duplicate(id: string): boolean;
  agent(channel: string, guild: string | undefined, user: string): Promise<Agent>;
}

export function textWatch(message: Message, filter: ResponseFilter) {
  const match = /^!watch\s+(reset|all|mention|off|keyword)(?:\s+(.+))?$/i.exec(message.content.trim());
  if (!match) return false;
  if (!message.guildId || message.author.bot || message.webhookId ||
      !canManageChannel(message.author.id, !!message.member?.permissionsIn(message.channelId).has(PermissionFlagsBits.ManageChannels))) return true;
  let reaction = '✅';
  try {
    filter.update(message.channelId, match[1].toLowerCase(), match[2]);
  } catch {
    logger.warn('[FILTER] watch.json に設定を保存できませんでした。');
    reaction = '❌';
  }
  return message.react(reaction).then(() => true, () => true);
}

// The response filter already handles mention, keyword, all and off. An
// ordinary post that passed it can invite the bot without another mention.
function canInvite(message: Message, botId: string) {
  const lines = message.content.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('>'));
  if (message.mentions.users.has(botId) &&
      lines.some(line => line.includes(`<@${botId}>`) || line.includes(`<@!${botId}>`))) return true;
  return message.type === MessageType.Default && lines.length > 0 && !message.mentions.users.size &&
    !message.mentions.everyone && !message.mentions.roles?.size && !/<@!?\d+>/.test(message.content);
}

export async function receive(ctx: MessageContext, message: Message) {
  if (message.author.bot || message.webhookId || message.system || message.interaction || message.interactionMetadata) return;
  if ((!message.content && !message.attachments.size) || ctx.duplicate(message.id)) return;
  if (consumeQuestionReply(message)) return;
  const watch = textWatch(message, ctx.filter);
  if (watch) { await watch; return; }
  const inCall = ctx.voice?.textHandler(message);
  // A direct answer to a spoken question needs no mention or keyword.
  if (inCall && ctx.filter.getEffectiveMode(message.channelId) !== 'off' && inCall.answer()) return;
  const botId = message.client.user.id;
  if (!ctx.filter.shouldRespond(message, botId, !!inCall)) return;
  if (inCall) return inCall.submit();

  // Pin the caller's room before any asynchronous work.
  const invitation = ctx.voice && message.guild && canInvite(message, botId)
    ? { channelId: message.guild.voiceStates.cache.get(message.author.id)?.channelId,
        react: (emoji: string) => message.react(emoji) } : undefined;
  await processConversation(ctx, {
    id: message.id, channelId: message.channelId,
    replyToMessageId: message.type === MessageType.Reply ? message.reference?.messageId : undefined,
    requesterId: message.author.id, author: message.author.username, content: message.content,
  }, message.guildId ?? undefined, message.attachments, invitation);
}

// Speech and chat share the same growth profile, session routing and tools.
export async function processConversation(
  ctx: Pick<MessageContext, 'agent' | 'growth' | 'temp' | 'model' | 'commandFor'>,
  message: IncomingMessage & { requesterId: string },
  guildId: string | undefined, attachments?: Message['attachments'], invitation?: VoiceInvitation,
) {
  if (message.voice?.signal.aborted) return;
  const images: string[] = [], files: string[] = [];
  // Learning stays tied to the sender and source channel even when the
  // conversation is shared across the whole server.
  let growth: ReturnType<GrowthStore['record']>;
  if (guildId && ctx.growth) {
    try {
      growth = ctx.growth.forChannel(message.channelId).record(
        message.requesterId, message.id, message.content, message.replyToMessageId,
        message.kind === 'voice' ? 'voice' : undefined,
      );
    } catch { logger.warn('[Growth] Failed to record experience'); }
  }
  try {
    const agent = await ctx.agent(message.channelId, guildId, message.requesterId);
    if (message.voice?.signal.aborted) return;
    const useStudyHints = agent.model === ctx.model;
    const prepare = async (signal: AbortSignal) => {
      if (growth?.canStudy && useStudyHints) {
        const { studyHint } = await import('../growth/practice.js');
        growth.studyHint = studyHint(process.env, message.content);
      }
      if (attachments?.size) return receiveAttachments(ctx.temp, attachments.values(), images, files, signal);
    };
    const voice = message.voice && growth?.clarification
      ? { ...message.voice, clarification: growth.clarification } : message.voice;
    const slashCommand = guildId ? ctx.commandFor?.(guildId, message, agent, invitation) : undefined;
    await agent.processMessage({ ...message, voice, growth, slashCommand }, images, files, prepare);
  } catch {
    if (message.voice?.signal.aborted) return;
    growth?.failure('provider');
    message.voice?.failed();
    logger.error('[BOT] Message processing failed');
  }
}
