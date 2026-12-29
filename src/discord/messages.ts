import { consumeQuestionReply } from './questions.js';
import { receiveAttachments } from '../security/attachments.js';
import { MessageType, PermissionFlagsBits, type Message } from 'discord.js';
import type { Agent } from '../core/bot.js';
import type { GrowthChannels, GrowthStore } from '../growth/store.js';
import { logger } from '../core/logger.js';
import { canManageChannel } from '../security/admin.js';
import { isResponseMode, type ResponseFilter } from './response_filter.js';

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
  const mode = match[1].toLowerCase();
  if (mode === 'reset') filter.clearOverride(message.channelId);
  else if (isResponseMode(mode)) filter.setOverride(message.channelId, mode, match[2]?.split(','));
  return message.react('✅').then(() => true, () => true);
}

export async function receive(ctx: MessageContext, message: Message) {
  if (message.author.bot || message.webhookId || message.system || message.interaction || message.interactionMetadata) return;
  if ((!message.content && !message.attachments.size) || ctx.duplicate(message.id)) return;
  if (consumeQuestionReply(message)) return;
  const watch = textWatch(message, ctx.filter);
  if (watch) { await watch; return; }
  if (!ctx.filter.shouldRespond(message, message.client.user.id)) return;

  const images: string[] = [], files: string[] = [];
  // First contact can create a personal session. Resolve the agent only
  // after recording, before any downloads can reorder incoming messages.
  let growth: ReturnType<GrowthStore['record']>;
  if (message.guildId && ctx.growth) {
    try {
      growth = ctx.growth.forChannel(message.channelId).record(message.author.id, message.id, message.content, message.reference?.messageId);
    } catch { logger.warn('[Growth] Failed to record experience'); }
  }
  try {
    const agent = await ctx.agent(message.channelId, message.guildId ?? undefined, message.author.id);
    const useStudyHints = agent.model === ctx.model;
    const prepare = async () => {
      if (growth && !growth.withheld && growth.hints.length < 3 && useStudyHints) {
        const { studyHint } = await import('../growth/practice.js');
        const hint = studyHint(process.env, message.content);
        if (hint) growth.hints.push(hint);
      }
      if (message.attachments.size) return receiveAttachments(ctx.temp, message.attachments.values(), images, files);
    };
    await agent.processMessage({
      id: message.id, channelId: message.channelId,
      replyToMessageId: message.type === MessageType.Reply ? message.reference?.messageId : undefined,
      requesterId: message.author.id, author: message.author.username, content: message.content, growth,
    }, images, files, prepare);
  } catch {
    growth?.failure('provider');
    logger.error('[BOT] Message processing failed');
  }
}
