import { consumeQuestionReply } from './questions.js';
import { receiveAttachments } from '../security/attachments.js';
import { MessageType, PermissionFlagsBits, type Message } from 'discord.js';
import type { Agent } from '../core/bot.js';
import type { IncomingMessage } from '../core/messages.js';
import type { GrowthChannels, GrowthStore } from '../growth/store.js';
import { logger } from '../core/logger.js';
import { canManageChannel } from '../security/admin.js';
import type { ResponseFilter } from './response_filter.js';

export interface MessageContext {
  filter: ResponseFilter;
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

export async function receive(ctx: MessageContext, message: Message) {
  if (message.author.bot || message.webhookId || message.system || message.interaction || message.interactionMetadata) return;
  if ((!message.content && !message.attachments.size) || ctx.duplicate(message.id)) return;
  if (consumeQuestionReply(message)) return;
  const watch = textWatch(message, ctx.filter);
  if (watch) { await watch; return; }
  if (!ctx.filter.shouldRespond(message, message.client.user.id)) return;

  await processConversation(ctx, {
    id: message.id, channelId: message.channelId,
    replyToMessageId: message.type === MessageType.Reply ? message.reference?.messageId : undefined,
    requesterId: message.author.id, author: message.author.username, content: message.content,
  }, message.guildId ?? undefined, message.attachments);
}

// Voice participation replaces the text watch/mention filter. Both inputs use the
// same growth profile, session routing, prompt, tools and delivery pipeline.
export async function processConversation(
  ctx: Pick<MessageContext, 'agent' | 'growth' | 'temp' | 'model'>,
  message: IncomingMessage & { requesterId: string },
  guildId: string | undefined, attachments?: Message['attachments'],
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
      if (growth && !growth.withheld && growth.hints.length < 3 && useStudyHints) {
        const { studyHint } = await import('../growth/practice.js');
        const hint = studyHint(process.env, message.content);
        if (hint) growth.hints.push(hint);
      }
      if (attachments?.size) return receiveAttachments(ctx.temp, attachments.values(), images, files, signal);
    };
    const voice = message.voice && growth?.clarification
      ? { ...message.voice, clarification: growth.clarification } : message.voice;
    await agent.processMessage({ ...message, voice, growth }, images, files, prepare);
  } catch {
    if (message.voice?.signal.aborted) return;
    growth?.failure('provider');
    message.voice?.failed();
    logger.error('[BOT] Message processing failed');
  }
}
