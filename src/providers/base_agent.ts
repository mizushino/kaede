import timers from 'node:timers/promises';
import { hasDiscordOutcome, replayStatus, sameConversation, type ActiveRequest } from '../core/queue_state.js';
import type { Agent } from '../core/bot.js';
import type { RequestCounter } from '../core/counter.js';
import type { IncomingMessage, PrepareMessage, QueuedMessage } from '../core/messages.js';
import type { Messenger } from '../core/messenger.js';
import type { Scheduler } from '../core/scheduler.js';
import { logger } from '../core/logger.js';
import { maxProviderAttempts, providerRetryDelayMs } from '../core/config.js';
import type { BaseProvider, ContextUsageInfo, ReasoningEffort } from './provider.js';

const DELIVERY_GRACE_MS = 10_000;

// A provider error can arrive while one or more Discord sends are still in
// progress. Give the entire group a single deadline and stop on disposal.
async function waitForDelivery(request: ActiveRequest, signal: AbortSignal) {
  if (!request.delivery || signal.aborted) return;
  const stop = Promise.withResolvers<void>();
  const cancel = () => stop.resolve();
  const timer = setTimeout(cancel, DELIVERY_GRACE_MS);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await Promise.race([request.delivery.finished.promise, stop.promise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

export type ModelRow = Record<string, string> & { id: string; autocompleteLabel: string };
export type ModelListing = {
  models: ModelRow[];
  columns: { key: string; header: string }[];
  footnote?: string;
};

/**
 * Shared lifecycle scaffolding for every agent. Subclasses provide a provider,
 * a prompt builder and an attempt strategy. The base owns the message queue,
 * processing loop and dispose plumbing common to all providers.
 */
export abstract class BaseAgent implements Agent {
  model: string;
  reasoningEffort: ReasoningEffort | '' = '';
  readonly messenger: Messenger;
  readonly workspaceDir: string;
  readonly counter: RequestCounter;
  readonly scheduler: Scheduler | undefined;
  readonly sessionKey: string;
  readonly botUserId: string;
  readonly queue: QueuedMessage[] = [];

  protected request?: ActiveRequest;
  private attemptController?: AbortController;
  private applied?: { model: string; effort?: ReasoningEffort | '' };
  private disposed = false;
  private readonly queueLifetime = new AbortController();
  protected get activeModel() { return this.applied?.model ?? this.model; }
  protected get activeEffort() { return this.applied?.effort ?? this.reasoningEffort; }
  protected processingPromise: Promise<void> | null = null;
  private readonly maxRetries = maxProviderAttempts();
  protected readonly providerLabel: string = 'AI';

  constructor(
    messenger: Messenger,
    workspaceDir: string,
    model: string,
    counter: RequestCounter,
    scheduler: Scheduler | undefined,
    sessionKey?: string,
    botUserId?: string,
  ) {
    this.messenger = messenger;
    this.workspaceDir = workspaceDir;
    this.model = model;
    this.counter = counter;
    this.scheduler = scheduler;
    this.sessionKey = sessionKey ?? messenger.channelId;
    this.botUserId = botUserId ?? '';
  }

  protected abstract get provider(): BaseProvider;
  protected abstract logTag(): string;
  protected abstract buildPrompt(items: QueuedMessage[]): string;
  protected abstract sendPrompt(prompt: string, items: QueuedMessage[]): Promise<void>;
  /** Recover provider state for subsequent turns and report whether the error is transient. */
  protected abstract recoverProvider(error: Error, interrupted: boolean): Promise<boolean>;

  async setModel(model: string, reasoningEffort?: ReasoningEffort | ''): Promise<void> {
    // The active provider may be in the middle of another user's turn.
    // Switch at the boundary of the next request with these settings.
    this.model = model;
    if (reasoningEffort !== undefined) this.reasoningEffort = reasoningEffort;
  }

  async getContextUsage(): Promise<ContextUsageInfo | null> {
    return this.provider.getContextUsage();
  }

  async processMessage(message: IncomingMessage, attachments: string[], files: string[] = [], prepare?: PrepareMessage): Promise<void> {
    if (this.disposed || message.voice?.signal.aborted) return;
    // Bind the queue lifetime before a live provider can start preparing a
    // follow-up. The download may outlive an attempt, but never its session.
    this.queue.push({
      message, attachments, files, model: message.model ?? this.model, effort: this.reasoningEffort,
      prepare: prepare?.bind(undefined, this.queueLifetime.signal),
    });
    if (!this.processingPromise) this.processingPromise = this.runProcessingLoop();
    else this.request?.onQueued?.();
    await this.processingPromise;
  }

  // Voice failures are shown privately through /voice status.
  protected async sendError(turn: Pick<ActiveRequest, 'kind'>, message: string) {
    if (!this.disposed && turn.kind !== 'voice') await this.messenger.sendError(message).catch(() => {});
  }

  private async runProcessingLoop(): Promise<void> {
    // Hold only cleanup and failure callbacks across deferrals. A draft
    // can still use the downloaded image and finish the original request.
    const cleanups: (() => Promise<void>)[] = [];
    const failures = new Set<NonNullable<IncomingMessage['growth']>['failure']>();
    const failed = (reason: 'tool' | 'provider') => failures.forEach(notify => notify(reason));
    try {
      while (this.queue.length && !this.disposed) {
        const first = this.queue.shift()!;
        let voice = first.message.voice;
        if (voice?.signal.aborted) continue;
        const { channelId, requesterId, kind } = first.message;
        const turn = {
          channelId, requesterId, kind, model: first.model ?? this.model, effort: first.effort,
          ...(voice && { voice: { ...voice, sourceId: first.message.id } }),
          onSteeredInput: (message: IncomingMessage) => {
            if (message.voice) {
              voice = message.voice;
              failures.clear();
            }
            if (message.growth) failures.add(message.growth.failure);
            if (this.request) this.request.meter = this.counter.startRequest(this.logTag(), 1);
          },
        };
        const batch = [first];
        while (this.queue.length && sameConversation(turn, this.queue[0])) batch.push(this.queue.shift()!);
        if (this.messenger.channelId !== channelId) this.messenger.setActiveChannel(channelId);
        this.messenger.requesterId = requesterId;
        const items: QueuedMessage[] = [];
        try {
          if (kind === 'voice') this.messenger.stopTyping();
          else await this.messenger.startTyping();
          this.messenger.setStatus('👀 check_message');
          for (const item of batch) {
            if (this.disposed) break;
            try {
              const cleanup = await item.prepare?.();
              if (cleanup) cleanups.push(cleanup);
              items.push(item);
              if (item.message.growth) failures.add(item.message.growth.failure);
            } catch (error) {
              if (this.disposed) break;
              // One failed download must not discard unrelated follow-ups.
              item.message.growth?.failure('tool');
              voice?.failed();
              await this.sendError(turn, (error as Error).message);
            }
          }
          if (this.disposed) break;
          if (!items.length || voice?.signal.aborted) continue;
          if (failures.size || voice) this.messenger.onToolFailure = () => {
            if (this.request) this.request.toolFailed = true;
            failed('tool');
          };
          if (this.applied && (this.applied.model !== turn.model || this.applied.effort !== turn.effort)) {
            await this.provider.setModel();
          }
          this.applied = { model: turn.model, effort: turn.effort };
          if (!await this.sendMessages(items, turn) && !this.disposed && !voice?.signal.aborted) {
            failed('provider');
            voice?.failed();
          }
        } catch (error) {
          if (this.disposed || voice?.signal.aborted) continue;
          voice?.failed();
          failed('provider');
          logger.error(`[${this.logTag()}] Processing error:`, error);
          await this.sendError(turn, (error as Error).message || String(error));
        } finally {
          this.messenger.onToolFailure = undefined;
          this.messenger.requesterId = undefined;
          if (this.queue[0]?.message.kind !== 'draft') {
            failures.clear();
            for (const release of cleanups.splice(0)) await release().catch(() => logger.warn('[BOT] Failed to remove temporary attachments'));
          }
        }
      }
    } finally {
      this.processingPromise = null;
      this.messenger.stopTyping();
      this.messenger.setIdle();
    }
  }

  private async attemptSend(request: ActiveRequest, items: QueuedMessage[], attempt: number) {
    const tag = this.logTag();
    try {
      const prompt = this.buildPrompt(items);
      logger.log(`[${tag}] Sending prompt (attempt ${attempt})`);
      await this.sendPrompt(prompt, items);
      logger.log(`[${tag}] Prompt completed`);
      return 'done';
    } catch (cause) {
      const status = replayStatus(request);
      if (status === 'cancelled') return 'fatal';
      if (status === 'delivery') return 'done';
      const error = cause instanceof Error ? cause : new Error(String(cause));
      logger.log(`[${tag}] Attempt ${attempt}/${this.maxRetries} failed: ${error.message.slice(0, 120)}`);
      const transient = await this.recoverProvider(error, status === 'interrupted');
      if (status === 'interrupted') {
        await this.sendError(request, '処理が中断されました。操作の重複を避けるため再実行していません。');
        return 'fatal';
      }
      if (transient && attempt < this.maxRetries) return 'retry';
      logger.error(`[${tag}] Error:`, error);
      await this.sendError(request, `${this.providerLabel} の応答を取得できませんでした。`);
      return 'fatal';
    }
  }

  private async sendMessages(items: QueuedMessage[], turn: Omit<ActiveRequest, 'queue' | 'meter'>): Promise<boolean> {
    const received = items.filter(item => item.message.kind !== 'draft').length;
    const source = items.findLast(item => item.message.kind !== 'draft')?.message;
    for (let attempt = 1; attempt <= this.maxRetries && !this.disposed; attempt++) {
      if (turn.voice?.signal.aborted) return false;
      const controller = this.attemptController = new AbortController();
      const request: ActiveRequest = {
        ...turn, queue: this.queue, queueLifetime: this.queueLifetime.signal,
        slashCommand: source?.slashCommand, sourceMessageId: source?.kind ? undefined : source?.id,
        // Retries have separate delivery receipts but share the original input.
        meter: this.counter.startRequest(this.logTag(), attempt === 1 ? received : 0), signal: controller.signal,
        react: (action, target) => this.messenger.react(action, target, controller.signal),
        discordApi: operation => this.messenger.discordApi(operation, turn.requesterId, controller.signal),
        // A single tool call in a merged batch cannot be attributed to every question.
        functionResult: items.length === 1 ? items[0].message.growth?.functionResult : undefined,
      };
      this.messenger.activeRequest = this.request = request;
      // Leaving a call cancels this turn, never the shared chat session.
      const cancel = () => {
        controller.abort();
        this.provider.sendToTerminal('\x03');
      };
      turn.voice?.signal.addEventListener('abort', cancel, { once: true });
      try {
        const outcome = await this.attemptSend(request, items, attempt);
        if (controller.signal.aborted || outcome === 'fatal') return false;
        if (request.delivery) {
          await waitForDelivery(request, controller.signal);
          if (controller.signal.aborted) return false;
          if (request.delivery) {
            // A request already submitted to Discord cannot safely be replayed.
            controller.abort();
            await this.sendError(request, '返信の送信を確認できませんでした。重複を避けるため再送していません。');
            return false;
          }
        }
        if (!request.partialSend && !request.sendFailed) {
          if (hasDiscordOutcome(request) || request.questionAsked) return true;
          if (outcome === 'done' && request.commandFallback && request.sourceMessageId && !request.voice) {
            // The provider may finish without calling send_message after a
            // rejected invitation. Deliver the reason once, never retry the join.
            try {
              await this.messenger.sendMessage(request.channelId, request.commandFallback, request.sourceMessageId);
              return true;
            } catch { /* Use the normal delivery error below. */ }
          }
          // A voice turn may end without sending anything. Failed attempts and
          // failed tools still follow the normal error and retry paths.
          if (outcome === 'done' && request.kind === 'voice' && request.voice && !request.toolFailed) {
            request.voice.silent?.();
            return true;
          }
        }
        // A completed AI turn is not a Discord receipt. Replaying it can repeat side effects.
        if (outcome === 'done' || replayStatus(request) !== 'safe') {
          await this.sendError(request, request.partialSend
            ? '返信の一部しか送信できませんでした。'
            : '返信を送信できませんでした。');
          return false;
        }
      } finally {
        turn.voice?.signal.removeEventListener('abort', cancel);
        controller.abort();
        this.attemptController = undefined;
        this.messenger.activeRequest = this.request = undefined;
      }
      // The attempt controller is already closed. A retry belongs to the
      // session and, for speech, the participant who initiated the turn.
      const signal = turn.voice
        ? AbortSignal.any([this.queueLifetime.signal, turn.voice.signal]) : this.queueLifetime.signal;
      try {
        await timers.setTimeout(attempt * providerRetryDelayMs, undefined, { signal });
      } catch (error) {
        if (signal.aborted) return false;
        throw error;
      }
    }
    return false;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.queueLifetime.abort();
    this.attemptController?.abort();
    this.queue.length = 0;
    this.messenger.dispose();
    await this.provider.dispose();
  }

  async deleteSession(): Promise<void> {
    // Allow cancelled turns to finish any in-flight persistence before
    // deleting the session. Otherwise a late write can restore its old ID.
    await this.processingPromise;
    await this.provider.deleteSession();
  }
}
