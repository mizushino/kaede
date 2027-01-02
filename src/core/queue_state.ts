import { randomUUID } from 'node:crypto';
import type { RequestMeter } from './counter.js';
import type { FunctionResult, QueuedMessage, VoiceTurn } from './messages.js';
import type { ReactionHandler } from './reactions.js';
import type { DiscordApiRequest, DiscordApiResponse } from './discord_api.js';

export type Reply = { channelId: string; content?: string; messageId?: string; imagePath?: string; interrupt?: boolean };

export interface ActiveRequest {
  signal?: AbortSignal;
  voice?: VoiceTurn & { sourceId: string };
  voiceQueued?: boolean;
  slashCommand?: QueuedMessage['message']['slashCommand'];
  sourceMessageId?: string;
  commandFallback?: string;
  /** Only a running provider that can take more input installs this listener. */
  onQueued?(): void;
  onSteeredInput?(message: QueuedMessage['message']): void;
  inputSteered?: boolean;
  /** Replies offered while Codex is acknowledging a text correction. */
  pendingSteerDrafts?: QueuedMessage[];
  functionResult?: FunctionResult;
  react?: ReactionHandler;
  reacted?: boolean;
  discordApi?: (operation: DiscordApiRequest) => Promise<DiscordApiResponse>;
  discordActionCompleted?: boolean;
  deferred?: boolean;
  questionAsked?: boolean;
  toolStarted?: boolean;
  toolFailed?: boolean;
  sendFailed?: boolean;
  partialSend?: boolean;
  delivery?: { count: number; finished: PromiseWithResolvers<void> };
  channelId: string;
  requesterId?: string;
  model: string;
  effort?: QueuedMessage['effort'];
  kind?: QueuedMessage['message']['kind'];
  queue: QueuedMessage[];
  /** Lives across turns, until disposal discards all queued messages. */
  queueLifetime?: AbortSignal;
  meter: RequestMeter;
}

export function acceptSteeredInput(request: ActiveRequest, message: QueuedMessage['message']) {
  request.inputSteered = true;
  request.slashCommand = message.slashCommand;
  request.sourceMessageId = message.kind ? undefined : message.id;
  request.commandFallback = undefined;
  if (message.voice) {
    request.voice = { ...message.voice, sourceId: message.id };
    request.voiceQueued = request.sendFailed = request.questionAsked = request.toolFailed = false;
    request.reacted = request.discordActionCompleted = false;
  }
  request.functionResult = message.voice ? message.growth?.functionResult : undefined;
  request.onSteeredInput?.(message);
}

export function hasDiscordOutcome(request: ActiveRequest) {
  return !!(request.meter.sent || request.voiceQueued || request.reacted || request.discordActionCompleted || request.deferred);
}

// The same guard applies to agent retries and fallbacks inside a provider.
// Delivery takes precedence over a tool start so the caller can check receipts.
export function replayStatus(request: ActiveRequest) {
  if (request.signal?.aborted || request.voice?.signal.aborted) return 'cancelled';
  if (request.delivery || request.partialSend || request.sendFailed || hasDiscordOutcome(request)) return 'delivery';
  // Replaying the original input would lose an accepted or pending correction.
  if (request.toolStarted || request.toolFailed || request.questionAsked || request.inputSteered || request.pendingSteerDrafts) {
    return 'interrupted';
  }
  return 'safe';
}

// Both tool adapters use the call bound to this turn. A shared chat session
// does not give a text request permission to stop another channel's speech.
export function stopSpeaking(request?: ActiveRequest) {
  request?.signal?.throwIfAborted();
  if (request?.kind !== 'voice' || !request.voice?.stopSpeaking) throw new Error('No active voice call');
  request.voice.signal.throwIfAborted();
  const stopped = request.voice.stopSpeaking();
  // Silence is the intended result, including when playback has already ended.
  request.discordActionCompleted = true;
  return { success: true, stopped };
}

// A provider can disconnect before Discord acknowledges a write.
export function beginDelivery(request?: ActiveRequest) {
  if (!request) return () => {};
  const pending = request.delivery ??= { count: 0, finished: Promise.withResolvers<void>() };
  if (!pending.count) request.meter.trackDelivery?.(pending.finished.promise);
  pending.count++;
  return () => {
    if (--pending.count === 0) {
      request.delivery = undefined;
      pending.finished.resolve();
    }
  };
}

// Only consecutive text messages from the same person can share a draft.
// Voice steering is handled by the live provider, never by draft batching.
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
  request.signal?.throwIfAborted();
  if (request.partialSend) throw new Error('Partial reply already sent. Do not resend.');
  const { channelId, messageId, imagePath, content } = reply;
  if (request.channelId !== channelId) throw new Error('Reply channel does not match the current request');
  if (!imagePath && !content?.trim()) throw new Error('A message or attachment is required');
  if (content && /overview/i.test(content) && /checkpoint[_\s]title/i.test(content)) {
    throw new Error('Internal summaries cannot be sent');
  }
  // Queue speech immediately, even if the speaker has continued.
  if (request.kind === 'voice') return;
  const { queue, model, effort, requesterId } = request;
  let end = 0;
  while (end < queue.length && sameConversation(request, queue[end])) end++;
  const pending = queue.slice(0, end);
  const first = pending.findIndex(item => item.message.kind !== 'draft');
  const steerDrafts = request.pendingSteerDrafts;
  if (!steerDrafts && first < 0) return;

  const marker = [
    '[Unsent draft]',
    ...(messageId ? [`replyTo: ${messageId}`] : []),
    ...(imagePath ? [`imagePath: ${imagePath}`] : []),
    ...(content ? [content] : []),
  ].join('\n');
  if (!(steerDrafts ?? pending).some(({ message }) => message.kind === 'draft' && message.content === marker)) {
    const draft: QueuedMessage = {
      message: { id: 'unsent-' + randomUUID(), kind: 'draft', requesterId, channelId, author: model, content: marker },
      model, effort, attachments: [], files: [],
    };
    if (steerDrafts) steerDrafts.push(draft);
    else queue.splice(first, 0, draft);
  }
  if (steerDrafts) {
    // Return immediately: the active Codex turn may itself be waiting for this tool.
    // The model gets the correction in this turn, or the queue owns both inputs.
    return { delivered: false, reason: 'incoming_correction',
      instruction: 'Reconsider this unsent draft when the new user input arrives.' };
  }
  request.deferred = true;
  // A corrected reply was accepted into the queue. A failed earlier tool
  // argument must not turn that successful deferral into a delivery error.
  request.sendFailed = false;
  return { queued: true, reason: 'new_messages_waiting', pendingCount: end - first };
}
