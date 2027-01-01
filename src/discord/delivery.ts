import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { AttachmentBuilder, type Client, type User } from 'discord.js';
import { isChatChannel } from './channel.js';
import { irodoriTranscript } from './voice/irodori.js';
import { logger } from '../core/logger.js';
import { queueSpeech } from '../core/messages.js';
import type { SendMessageResult } from '../core/messenger.js';
import { beginDelivery, type ActiveRequest, type Reply } from '../core/queue_state.js';
import { attachmentBytes } from '../security/attachments.js';

type ReplyObserver = (channel: string, user: string, source: string, id: string, content: string) => void;
const observers = new WeakMap<Client, ReplyObserver>();
export function observeReplies(client: Client, observer: ReplyObserver) {
  observers.set(client, observer);
}

export function* discordChunks(text: string) {
  while (text.length > 2000) {
    let end = text.lastIndexOf('\n', 1999) + 1;
    if (!end) end = text.lastIndexOf(' ', 1999) + 1;
    if (!end) end = /[\uD800-\uDBFF]/.test(text[1999]) ? 1999 : 2000;
    const chunk = text.slice(0, end);
    if (chunk.trim()) yield chunk;
    text = text.slice(end);
  }
  if (text.trim()) yield text;
}

// Both native and MCP tools count only acknowledged Discord messages.
export async function sendDiscordMessage(client: Client, reply: Reply, request?: ActiveRequest): Promise<SendMessageResult> {
  const messageIds: string[] = [];
  let author: User;
  const finish = beginDelivery(request);
  try {
    const { channelId, content, imagePath, messageId: replyTo } = reply;
    request?.signal?.throwIfAborted();
    if (request?.partialSend) throw new Error('Partial reply already sent. Do not resend.');
    if (request && request.channelId !== channelId) throw new Error('Reply channel does not match the current request');
    if (request?.kind === 'voice' || request?.voice) {
      const { voice, requesterId } = request;
      if (!voice) throw new Error('No active voice call');
      voice.signal.throwIfAborted();
      if (imagePath || !content?.trim()) throw new Error('Voice replies require spoken content only. Omit imagePath.');
      if (reply.interrupt !== undefined && typeof reply.interrupt !== 'boolean') throw new Error('interrupt must be a boolean');
      const playback = reply.interrupt === undefined
        ? queueSpeech(voice, content)
        : queueSpeech(voice, content, reply.interrupt ? 'reply' : 'continuation');
      if (playback.status === 'empty') throw new Error('Voice reply contains no speakable text.');
      if (playback.status === 'unavailable') throw new Error('No active voice participant');
      request.sendFailed = false;
      if (playback.status === 'duplicate') {
        return { success: true, channelId, voiceQueued: false, duplicate: true, messagesSent: 0, messageIds: [] };
      }
      request.voiceQueued = true;
      // Let the next turn start while speech plays. History uses a local key
      // only after playback, independent of the provider attempt's lifetime.
      void playback.finished.then(played => {
        if (played && !voice.signal.aborted && requesterId) {
          observers.get(client)?.(channelId, requesterId, voice.sourceId, 'voice:' + randomUUID(),
            voice.irodori ? irodoriTranscript(content) : content);
        }
      }).catch(() => logger.warn('[Voice] Failed to complete spoken reply'));
      return { success: true, channelId, voiceQueued: true, messagesSent: 0, messageIds: [] };
    }
    const parts = [...discordChunks(content ?? '')];
    if (!parts.length && !imagePath) throw new Error('A message or attachment is required');
    const channel = await client.channels.fetch(channelId);
    if (!isChatChannel(channel)) {
      throw new Error('Channel not found or not a text channel');
    }
    const file = imagePath && new AttachmentBuilder(await attachmentBytes(imagePath), { name: path.basename(imagePath) });
    do {
      request?.signal?.throwIfAborted();
      const index = messageIds.length;
      const sent = await channel.send({
        content: parts[index],
        ...(index === 0 && replyTo && { reply: { messageReference: replyTo, failIfNotExists: false } }),
        ...(file && index + 1 >= parts.length && { files: [file] }),
      });
      messageIds.push(sent.id);
      author ??= sent.author;
      request?.meter.sentMessages();
    } while (messageIds.length < parts.length);
    if (request) request.sendFailed = false;
    // Only the first chunk has a Discord reply reference. Capture the whole
    // acknowledged answer once, tied to the requester of this specific turn.
    const messageId = messageIds[0];
    if (request?.requesterId && request.kind !== 'command' && request.kind !== 'schedule' && replyTo && messageId) {
      observers.get(client)?.(channelId, request.requesterId, replyTo, messageId, parts.join(''));
    }
    return {
      success: true, messagesSent: messageIds.length, channelId, messageId, messageIds,
      username: author.username, userId: author.id,
    };
  } catch (error) {
    if (request) {
      request.sendFailed = true;
      if (messageIds.length) request.partialSend = true;
    }
    throw error;
  } finally {
    finish();
  }
}
