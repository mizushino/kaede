import { randomUUID } from 'node:crypto';
import type { RequestCounter } from './counter.js';
import type { QueuedMessage } from './messages.js';

type Reply = { channelId: string; content?: string; messageId?: string; imagePath?: string };

export interface ActiveRequest {
  signal?: AbortSignal;
  deferred?: boolean;
  questionAsked?: boolean;
  toolStarted?: boolean;
  sendFailed?: boolean;
  partialSend?: boolean;
  delivery?: { count: number; finished: PromiseWithResolvers<void> };
  channelId: string;
  requesterId?: string;
  model: string;
  effort?: QueuedMessage['effort'];
  kind?: QueuedMessage['message']['kind'];
  queue: QueuedMessage[];
  meter: ReturnType<RequestCounter['startRequest']>;
}

// Only consecutive follow-ups from the same person can supersede a reply.
// Commands and scheduled jobs always have a separate lifecycle.
export function sameConversation(request: Pick<ActiveRequest, 'channelId' | 'requesterId' | 'model' | 'effort' | 'kind'>, item: QueuedMessage) {
  const { message } = item;
  return (!request.kind || request.kind === 'draft') && (!message.kind || message.kind === 'draft') &&
    request.channelId === message.channelId && request.requesterId === message.requesterId &&
    request.model === item.model && request.effort === item.effort;
}

const active = new Map<string, ActiveRequest>();

export function activeRequest(sessionKey: string) {
  return active.get(sessionKey);
}

export function bindMcpQueue(sessionKey: string, request: ActiveRequest) {
  active.set(sessionKey, request);
  return () => {
    if (active.get(sessionKey) === request) active.delete(sessionKey);
  };
}

export function deferReplyIfPending(request: ActiveRequest, reply: Reply) {
  const { channelId, messageId, imagePath, content } = reply;
  if (request.channelId !== channelId) throw new Error('Reply channel does not match the current request');
  const { queue, model, effort, requesterId } = request;
  let end = 0;
  while (end < queue.length && sameConversation(request, queue[end])) end++;
  const pending = queue.slice(0, end);
  const first = pending.findIndex(item => item.message.kind !== 'draft');
  if (first < 0) return;

  const marker = [
    '[Unsent draft]',
    ...(messageId ? [`replyTo: ${messageId}`] : []),
    ...(imagePath ? [`imagePath: ${imagePath}`] : []),
    ...(content ? [content] : []),
  ].join('\n');
  if (!pending.some(({ message }) => message.kind === 'draft' && message.content === marker)) {
    queue.splice(first, 0, {
      message: { id: 'unsent-' + randomUUID(), kind: 'draft', requesterId, channelId, author: model, content: marker },
      model, effort, attachments: [], files: [],
    });
  }
  return { queued: true, reason: 'new_messages_waiting', pendingCount: end - first };
}
