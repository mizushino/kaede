import type { QueuedMessage } from '../core/messages.js';
import { acceptSteeredInput, hasDiscordOutcome, type ActiveRequest } from '../core/queue_state.js';

async function prepareForSteering(item: QueuedMessage, lifetime?: AbortSignal) {
  if (!item.prepare) return;
  // The ordinary queue acquires both the preparation and its cleanup together.
  // Until then the agent may shut down, even after the current turn has ended.
  const prepared = Promise.resolve().then(item.prepare);
  let claimed = false;
  let discard: (() => void) | undefined;
  item.prepare = () => {
    claimed = true;
    if (discard) lifetime?.removeEventListener('abort', discard);
    return prepared;
  };
  const release = await prepared;
  if (release && !claimed && lifetime) {
    if (lifetime.aborted) await release();
    else {
      discard = () => { void release().catch(() => {}); };
      lifetime.addEventListener('abort', discard, { once: true });
    }
  }
  return release;
}

// Take only consecutive, prepared inputs addressed to this exact conversation.
// Everything else stays in the normal agent queue, including attachment cleanup.
export function listenForCodexInput(request: ActiveRequest, prompt: (item: QueuedMessage) => string,
  steer: (text: string) => Promise<boolean>) {
  let listening = true;
  let busy = false;

  function eligible(item: QueuedMessage) {
    const { message } = item;
    if (!listening || request.signal?.aborted || request.queue[0] !== item ||
      !request.requesterId || message.requesterId !== request.requesterId || message.channelId !== request.channelId ||
      item.model !== request.model || item.effort !== request.effort || item.attachments.length || item.files.length ||
      request.questionAsked || request.deferred || request.partialSend || request.delivery) return false;
    if (request.kind === 'voice') {
      return message.kind === 'voice' && !!request.voice && !request.voice.signal.aborted &&
        message.voice?.signal === request.voice.signal;
    }
    return !request.kind && !message.kind && !hasDiscordOutcome(request);
  }

  function stop() {
    listening = false;
    if (request.onQueued === notify) request.onQueued = undefined;
  }

  async function drain() {
    if (busy) return;
    busy = true;
    try {
      while (request.queue.length && eligible(request.queue[0])) {
        const item = request.queue[0];
        if (item.prepare) {
          if (await prepareForSteering(item, request.queueLifetime)) {
            stop();
            return;
          }
          if (!eligible(item)) return;
        }
        const text = prompt(item);
        const drafts: QueuedMessage[] | undefined = item.message.kind ? undefined : [];
        request.pendingSteerDrafts = drafts;
        request.queue.shift();
        let accepted: boolean;
        try {
          accepted = await steer(text);
        } catch {
          // A disconnect cannot tell us whether Codex consumed this input.
          // Do not replay the original request or the uncertain correction.
          request.inputSteered = true;
          if (!request.signal?.aborted && !item.message.voice?.signal.aborted) {
            item.message.voice?.failed();
            item.message.growth?.failure('provider');
          }
          stop();
          return;
        } finally {
          if (drafts) request.pendingSteerDrafts = undefined;
        }
        if (!accepted) {
          // A rejected steer (including one that missed the turn) is still
          // a normal incoming message. Preserve its position ahead of later arrivals.
          request.queue.unshift(...(drafts ?? []), item);
          if (drafts?.length) {
            request.deferred = true;
            request.sendFailed = false;
          }
          stop();
          return;
        }
        if (!request.signal?.aborted && !item.message.voice?.signal.aborted) {
          acceptSteeredInput(request, item.message);
        }
      }
    } catch {
      // Preparation failed before sending. The queue owns its ordinary error handling.
      stop();
    } finally {
      busy = false;
    }
  }

  function notify() { void drain(); }
  request.onQueued = notify;
  notify();
  return stop;
}
