import { randomUUID } from 'node:crypto';
import type { QueuedMessage } from './messages.js';

type Reply = { channelId: string; content?: string; messageId?: string; imagePath?: string };
type ReplyContext = { queue: QueuedMessage[]; model: string };

// The bot handles MCP calls in-process. Keep only the live queue for each
// active request so private messages never need a second copy on disk.
const activeQueues = new Map<string, ReplyContext>();

export function bindMcpQueue(sessionKey: string, queue: QueuedMessage[], model: string) {
  const context = { queue, model };
  activeQueues.set(sessionKey, context);
  return () => {
    if (activeQueues.get(sessionKey) === context) activeQueues.delete(sessionKey);
  };
}

export function deferMcpReply(sessionKey: string, reply: Reply) {
  const context = activeQueues.get(sessionKey);
  if (context) return deferReplyIfPending(context, reply);
}

export function deferReplyIfPending({ queue, model }: ReplyContext, reply: Reply) {
  // Drafts precede new input in send order. A retry of the same tool call
  // must neither duplicate a draft nor inflate the unread count.
  const firstPending = queue.findIndex(item => item.message.kind !== 'draft');
  if (firstPending < 0) return;
  const pendingCount = queue.length - firstPending;
  const { channelId, messageId, imagePath, content } = reply;
  const marker = [
    '[Unsent draft]',
    ...(messageId ? [`replyTo: ${messageId}`] : []),
    ...(imagePath ? [`imagePath: ${imagePath}`] : []),
    ...(content ? [content] : []),
  ].join('\n');
  if (!queue.some(({ message }) => message.kind === 'draft' && message.channelId === channelId && message.content === marker)) {
    queue.splice(firstPending, 0, {
      message: { id: `unsent-${randomUUID()}`, kind: 'draft', channelId, author: model, content: marker },
      attachments: [],
      files: [],
    });
  }
  return { queued: true, reason: 'new_messages_waiting', pendingCount };
}
