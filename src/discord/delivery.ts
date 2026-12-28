import path from 'node:path';
import { AttachmentBuilder, type Client, TextChannel, ThreadChannel } from 'discord.js';
import type { ActiveRequest, Reply } from '../core/queue_state.js';
import { attachmentBytes } from '../security/attachments.js';

type ReplyObserver = (channel: string, user: string, source: string, id: string, content: string) => void;
const observers = new WeakMap<Client, ReplyObserver>();
export function observeReplies(client: Client, observer: ReplyObserver) {
  observers.set(client, observer);
}

function* chunks(text: string) {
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
export async function sendDiscordMessage(client: Client, reply: Reply, request?: ActiveRequest) {
  let count = 0;
  let id: string | undefined;
  // Publish the in-flight operation before the first await. Native and MCP
  // providers can finish or disconnect before Discord returns its receipt.
  const pending = request && (request.delivery ??= { count: 0, finished: Promise.withResolvers<void>() });
  if (pending) pending.count++;
  try {
    const { channelId, content, imagePath, messageId } = reply;
    request?.signal?.throwIfAborted();
    if (request?.partialSend) throw new Error('Partial reply already sent. Do not resend.');
    if (request && request.channelId !== channelId) throw new Error('Reply channel does not match the current request');
    const parts = [...chunks(content ?? '')];
    if (!parts.length && !imagePath) throw new Error('A message or attachment is required');
    const channel = await client.channels.fetch(channelId);
    if (!(channel instanceof TextChannel || channel instanceof ThreadChannel)) {
      throw new Error('Channel not found or not a text channel');
    }
    const file = imagePath && new AttachmentBuilder(await attachmentBytes(imagePath), { name: path.basename(imagePath) });
    do {
      request?.signal?.throwIfAborted();
      const sent = await channel.send({
        content: parts[count],
        ...(count === 0 && messageId && { reply: { messageReference: messageId, failIfNotExists: false } }),
        ...(file && count + 1 >= parts.length && { files: [file] }),
      });
      id ??= sent.id;
      count++;
      request?.meter.sentMessages();
    } while (count < parts.length);
    if (request) request.sendFailed = false;
    // Only the first chunk has a Discord reply reference. Capture the whole
    // acknowledged answer once, tied to the requester of this specific turn.
    if (request?.requesterId && request.kind !== 'command' && request.kind !== 'schedule' && messageId && id) {
      observers.get(client)?.(channelId, request.requesterId, messageId, id, parts.join(''));
    }
    return { id, count };
  } catch (error) {
    if (request) {
      request.sendFailed = true;
      if (count) request.partialSend = true;
    }
    throw error;
  } finally {
    if (request && pending && --pending.count === 0) {
      request.delivery = undefined;
      pending.finished.resolve();
    }
  }
}
