import { consumeQuestionReply } from './questions.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PermissionFlagsBits, type Message } from 'discord.js';
import type { Agent } from '../core/bot.js';
import type { GrowthChannels } from '../growth/store.js';
import { studyHint } from '../growth/practice.js';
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
  download(url: string, file: string): Promise<void>;
}

export async function textWatch(message: Message, filter: ResponseFilter) {
  const match = /^!watch\s+(reset|all|mention|off|keyword)(?:\s+(.+))?$/i.exec(message.content.trim());
  if (!match) return false;
  if (!message.guildId || message.author.bot || message.webhookId ||
      !canManageChannel(message.author.id, !!message.member?.permissionsIn(message.channelId).has(PermissionFlagsBits.ManageChannels))) return true;
  const mode = match[1].toLowerCase();
  if (mode === 'reset') filter.clearOverride(message.channelId);
  else if (isResponseMode(mode)) filter.setOverride(message.channelId, mode, match[2]?.split(','));
  await message.react('✅').catch(() => {});
  return true;
}

export async function receive(ctx: MessageContext, message: Message) {
  if (message.author.bot || message.webhookId || message.system || message.interaction || message.interactionMetadata) return;
  if ((!message.content && !message.attachments.size) || ctx.duplicate(message.id)) return;
  if (consumeQuestionReply(message)) return;
  if (await textWatch(message, ctx.filter)) return;
  if (!ctx.filter.shouldRespond(message, message.client.user.id)) return;

  const images: string[] = [], files: string[] = [];
  for (const attachment of message.attachments.values()) {
    const file = path.join(ctx.temp, randomUUID() + '_' + path.basename(attachment.name));
    try {
      await ctx.download(attachment.url, file);
      (attachment.contentType?.startsWith('image/') ? images : files).push(file);
    } catch { logger.warn('[BOT] Could not download an attachment'); }
  }

  // Capture session and consent before awaiting provider startup.
  const agentPromise = ctx.agent(message.channelId, message.guildId ?? undefined, message.author.id);
  let growth;
  if (message.guildId && ctx.growth) {
    try {
      growth = ctx.growth.forChannel(message.channelId).record(message.author.id, message.id, message.content, message.reference?.messageId);
    } catch { logger.warn('[Growth] Failed to record experience'); }
  }
  try {
    const agent = await agentPromise;
    if (growth && !growth.withheld && growth.hints.length < 3 && agent.model === ctx.model) {
      const hint = studyHint(process.env, message.content);
      if (hint) growth.hints.push(hint);
    }
    await agent.processMessage({
      id: message.id, requesterId: message.author.id, channelId: message.channelId, author: message.author.username, content: message.content, growth,
    }, images, files);
  } catch {
    growth?.failure('provider');
    logger.error('[BOT] Message processing failed');
  }
}
