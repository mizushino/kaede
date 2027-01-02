import { logger } from '../../core/logger.js';
import type { VoicePlayback, VoiceTurn } from '../../core/messages.js';
import { afterSpokenOpening, irodoriChunks, irodoriTranscript } from './irodori.js';
import type { Speaker } from './speaker.js';
import { streamReply, type Synthesis } from './speech.js';
import type { VoiceTransport } from './transport.js';

type Playback = {
  speaker: Speaker;
  kind: NonNullable<Parameters<VoiceTurn['speak']>[1]>;
  chunks: string[];
  replaceTail?: (rest: string[]) => void;
  controller: AbortController;
  onStart?: () => void;
  completion: PromiseWithResolvers<boolean>;
};

interface Output {
  synthesis(): Synthesis;
  checkChannel(): void;
  play: VoiceTransport['play'];
  played(): void;
}

const interrupted = '返事の読み上げを中断しました。';

// One player serves the entire call. Deduplication belongs to an individual turn.
export class PlaybackQueue {
  private playing?: Playback;
  private waiting: Playback[] = [];
  private talking = 0;
  private resume?: () => void;

  constructor(private readonly output: Output) {}

  get busy() { return !!this.playing; }

  // The player is shared. Each microphone holds it independently until
  // segmentation, stream loss or departure, including with offline ASR.
  hold(speaker: Speaker) {
    this.talking++;
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      speaker.signal.removeEventListener('abort', release);
      this.talking--;
      if (!this.talking) this.resume?.();
    };
    speaker.signal.addEventListener('abort', release, { once: true });
    return release;
  }

  async waitForQuiet(signal: AbortSignal) {
    while (this.talking) {
      signal.throwIfAborted();
      const ready = Promise.withResolvers<void>();
      const release = () => ready.resolve();
      this.resume = release;
      signal.addEventListener('abort', release, { once: true });
      await ready.promise;
      signal.removeEventListener('abort', release);
      this.resume = undefined;
    }
    signal.throwIfAborted();
  }

  forTurn(speaker: Speaker) {
    let last: { text: string; playback: Playback } | undefined;
    return (text: string, kind?: Playback['kind'], onStart?: () => void): VoicePlayback => {
      if (!speaker.active) return { status: 'unavailable' };
      const chunks = irodoriChunks(text);
      if (!chunks.length) {
        speaker.report('読み上げられる内容がありません。');
        return { status: 'empty' };
      }
      if (!kind && last && !last.playback.controller.signal.aborted) {
        if (irodoriTranscript(last.text) === irodoriTranscript(text)) return { status: 'duplicate' };
        const playing = last.playback;
        if (playing === this.playing && playing.replaceTail) {
          const rest = afterSpokenOpening(text, playing.chunks[0]);
          if (rest) {
            playing.replaceTail(rest);
            last.text = text;
            // Only the revised send should enter history.
            playing.completion.resolve(false);
            playing.completion = Promise.withResolvers<boolean>();
            this.cancelWhere(item => item.kind === 'continuation');
            logger.log('[Voice] 再生中の冒頭を維持し、続きだけを更新しました。');
            return this.receipt(playing);
          }
        }
      }
      const reply: Playback = {
        speaker, kind: kind ?? 'reply', chunks, controller: new AbortController(), onStart,
        completion: Promise.withResolvers<boolean>(),
      };
      if (reply.kind === 'reply') {
        last = { text, playback: reply };
        // Pending questions and approval notices survive reply replacement.
        this.cancelWhere(item => item === this.playing || item.kind !== 'prompt');
        this.waiting.unshift(reply);
      } else {
        this.waiting.push(reply);
      }
      if (!this.playing) void this.drain();
      return this.receipt(reply);
    };
  }

  private receipt(item: Playback): VoicePlayback {
    const { completion } = item;
    return {
      status: 'queued',
      finished: completion.promise,
      // An expired question can withdraw its own prompt without stopping the call.
      cancel: () => this.cancelWhere(other => other.completion === completion),
    };
  }

  stop(speaker?: Speaker) {
    return this.cancelWhere(item => !speaker || item.speaker === speaker);
  }

  stopSpeaking(requester: Speaker) {
    if (!requester.active) return false;
    const stopped = this.stop();
    requester.report(stopped ? interrupted : '現在、読み上げ中の返事はありません。');
    return stopped;
  }

  private cancelWhere(matches: (item: Playback) => boolean) {
    let stopped = false;
    const cancel = (item: Playback) => {
      if (!matches(item) || item.controller.signal.aborted) return false;
      item.controller.abort();
      item.completion.resolve(false);
      if (!item.speaker.signal.aborted && (item === this.playing || item.kind !== 'prompt')) {
        item.speaker.report(interrupted);
      }
      stopped = true;
      return true;
    };
    // Keep ownership of the player until its asynchronous cleanup finishes.
    if (this.playing) cancel(this.playing);
    this.waiting = this.waiting.filter(item => !cancel(item));
    return stopped;
  }

  private async drain() {
    while (this.waiting.length) {
      const reply = this.playing = this.waiting.shift()!;
      const { speaker, chunks, controller } = reply;
      const signal = AbortSignal.any([speaker.signal, controller.signal]);
      let stage = '音声合成';
      let played = false;
      try {
        if (signal.aborted || !speaker.active) continue;
        if (this.talking) {
          speaker.report('参加者が話し終わるのを待っています。');
          await this.waitForQuiet(signal);
        }
        if (signal.aborted || !speaker.active) continue;
        // A change during playback takes effect at the next reply boundary.
        const tts = this.output.synthesis();
        speaker.report('返事の音声を合成中です。');
        const checkChannel = () => {
          this.output.checkChannel();
          signal.throwIfAborted();
          if (!speaker.active) throw new Error('Caller left');
        };
        async function* audio() {
          try {
            for await (const pcm of streamReply(tts, chunks, signal, reply)) {
              checkChannel();
              yield pcm;
            }
          } catch (error) {
            stage = '音声合成';
            throw error;
          }
        }
        checkChannel();
        stage = '再生';
        await this.output.play(audio(), signal, () => {
          if (signal.aborted) return;
          speaker.report('返事を再生中です。');
          reply.onStart?.();
        });
        if (signal.aborted || !speaker.active) continue;
        this.output.played();
        speaker.report('返事を再生しました。');
        played = true;
      } catch {
        if (!signal.aborted) speaker.report(stage + 'に失敗しました。');
      } finally {
        this.playing = undefined;
        reply.completion.resolve(played);
        // A playback error can leave an in-flight request for the next phrase.
        if (!played) controller.abort();
      }
    }
  }
}
