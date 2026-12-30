import { randomUUID } from 'node:crypto';
import type { CopilotSession, SessionEvent } from '@github/copilot-sdk';
import { logger } from '../core/logger.js';
import type { QueuedMessage } from '../core/messages.js';
import type { ActiveRequest } from '../core/queue_state.js';

type Pending = { item: QueuedMessage; messageId?: string };

// One instance per Copilot send/idle cycle. The normal agent loop still owns
// the queue and the turn deadline. Only remove eligible items from its head.
export class CopilotVoiceSteering {
  private readonly pending = new Map<string, Pending>();
  private readonly blocked = new Set<string>();
  private sending = false;
  private idle = false;
  private closed = false;

  constructor(
    private readonly request: ActiveRequest,
    private readonly session: CopilotSession,
    private readonly prompt: (item: QueuedMessage) => string,
    private readonly canSend: () => boolean,
    private readonly done: () => void,
  ) {}

  start() {
    if (this.closed) return;
    this.request.onQueued = () => { void this.drain(); };
    this.request.onQueued();
  }

  private eligible(item: QueuedMessage) {
    const { message, attachments, files, model, effort } = item;
    const r = this.request;
    return !this.closed && !this.idle && !r.signal?.aborted && !!r.voice && !r.voice.signal.aborted &&
      r.queue[0] === item && message.kind === 'voice' && message.voice?.signal === r.voice.signal &&
      !!r.requesterId && r.requesterId === message.requesterId && r.channelId === message.channelId &&
      model === r.model && effort === r.effort && !attachments.length && !files.length && this.canSend();
  }

  private async drain() {
    if (this.sending) return;
    this.sending = true;
    const { queue } = this.request;
    try {
      while (queue.length && this.eligible(queue[0])) {
        const item = queue[0];
        // If idle or a question wins the race, the normal loop reuses exactly
        // the same preparation, including any attachment cleanup or error.
        if (item.prepare) {
          const prepared = Promise.resolve().then(item.prepare);
          item.prepare = () => prepared;
          if (await prepared || !this.eligible(item)) return;
        }
        const prompt = this.prompt(item);
        const clientTurnId = randomUUID();
        const entry: Pending = { item };
        this.pending.set(clientTurnId, entry);
        queue.shift();
        try {
          entry.messageId = await this.session.send({ prompt, mode: 'immediate', clientTurnId });
          if (this.blocked.delete(entry.messageId)) this.rejectBlocked(clientTurnId);
        } catch {
          // A user.message event may have arrived before the RPC settled.
          // Never replay an input Copilot has already consumed.
          if (!this.pending.delete(clientTurnId)) continue;
          if (!this.closed && !this.request.signal?.aborted && !item.message.voice?.signal.aborted) {
            queue.unshift(item);
            this.request.onQueued = undefined;
            logger.warn('[Voice] Copilot への追加入力を通常の順番待ちに戻しました。');
            this.finishIfIdle();
          }
          return;
        }
      }
    } catch {
      // Preparation or prompt construction failed before removing the item.
      // Leave it to the normal per-message error handling.
      this.request.onQueued = undefined;
    } finally {
      this.sending = false;
    }
  }

  event(event: SessionEvent) {
    if (this.closed) return;
    if (event.type === 'session.idle') {
      // An idle from the previous run can cross an immediate send in flight.
      // That send will start its own run. Keep the same owner until its idle.
      this.idle = true;
      this.finishIfIdle();
    } else if (event.type === 'user.message' && event.data.clientTurnId) {
      const pending = this.pending.get(event.data.clientTurnId);
      if (!pending) return;
      this.pending.delete(event.data.clientTurnId);
      this.idle = false;
      const { message } = pending.item;
      const r = this.request;
      if (r.signal?.aborted || message.voice!.signal.aborted) return;
      // Playback holds a reference to the previous object for history.
      r.voice = { ...message.voice!, sourceId: message.id };
      r.functionResult = message.growth?.functionResult;
      r.voiceSteered = true;
      r.voiceQueued = r.sendFailed = r.questionAsked = r.toolFailed = false;
      r.reacted = r.discordActionCompleted = false;
      r.onVoiceInput?.(message);
      logger.log(event.data.delivery === 'steering'
        ? '[Voice] Copilot が処理中のターンに追加の発話を取り込みました。'
        : '[Voice] Copilot が追加の発話を次のターンで受け取りました。');
      // More input may have arrived after the previous idle and before this receipt.
      r.onQueued?.();
    } else if (event.type === 'session.warning' && event.data.warningType === 'policy_blocked') {
      // Blocked prompts have no user.message. Their warning can precede the RPC result.
      const id = event.data.originatingMessageId;
      if (!id) return;
      for (const [key, pending] of this.pending) {
        if (pending.messageId === id) return this.rejectBlocked(key);
      }
      if (this.sending) this.blocked.add(id);
    }
  }

  private rejectBlocked(key: string) {
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    this.failed(entry.item);
    this.finishIfIdle();
  }

  private failed({ message }: QueuedMessage) {
    if (message.voice?.signal.aborted || this.request.signal?.aborted) return;
    message.voice?.failed();
    message.growth?.failure('provider');
  }

  private finishIfIdle() {
    if (!this.idle || this.pending.size) return;
    this.close();
    this.done();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.request.onQueued = undefined;
    // A disconnect can leave the fate of an immediate send unknown.
    // Replaying the original prompt alone would discard the correction.
    if (this.pending.size) this.request.voiceSteered = true;
    for (const { item } of this.pending.values()) this.failed(item);
    this.pending.clear();
  }
}
