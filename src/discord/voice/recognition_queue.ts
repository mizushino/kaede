import { logger } from '../../core/logger.js';
import type { Speaker } from './speaker.js';
import type { Recognition, Speech } from './speech.js';

type Clip = { speaker: Speaker; pcm: Buffer; startedAt: number; queuedAt: number; recognition?: Recognition };

// Serialize ASR within a call, independently of pending AI turns and playback.
export class RecognitionQueue {
  private waiting: Clip[] = [];
  private running = false;
  private readonly stats = { streamed: 0, offline: 0, waitMs: 0, maxMs: 0 };

  constructor(
    private readonly speech: Pick<Speech, 'transcribe'>,
    private readonly transcript: (speaker: Speaker, startedAt: number, text: string) => void,
  ) {}

  get busy() { return this.running; }

  enqueue(speaker: Speaker, pcm: Buffer, recognition: Recognition | undefined, startedAt: number) {
    if (this.waiting.length >= 3) this.waiting.shift()?.recognition?.cancel();
    this.waiting.push({ speaker, pcm, startedAt, queuedAt: performance.now(), recognition });
    if (!this.running) void this.drain();
  }

  remove(speaker: Speaker) {
    this.waiting = this.waiting.filter(clip => {
      if (clip.speaker !== speaker) return true;
      clip.recognition?.cancel();
      return false;
    });
  }

  close() {
    for (const clip of this.waiting) clip.recognition?.cancel();
    this.waiting.length = 0;
    const { streamed, offline, waitMs, maxMs } = this.stats;
    if (streamed + offline) {
      logger.log(`[Voice] ASR ストリーミング ${streamed} 件、一括 ${offline} 件。` +
        `発話確定後の待ち時間は平均 ${Math.round(waitMs / (streamed + offline))} ms、最大 ${Math.round(maxMs)} ms。`);
    }
  }

  private async drain() {
    this.running = true;
    try {
      while (this.waiting.length) {
        const { speaker, pcm, startedAt, queuedAt, recognition } = this.waiting.shift()!;
        if (!speaker.active || performance.now() - queuedAt > 30_000) {
          recognition?.cancel();
          continue;
        }
        try {
          speaker.report('音声を認識中です。');
          const streamed = await recognition?.finish();
          if (!speaker.active) continue;
          const heard = (streamed ?? await this.speech.transcribe(pcm, speaker.signal)).trim();
          if (!speaker.active) continue;
          // Include queueing after segmentation. Keep only call-wide totals.
          const waitMs = performance.now() - queuedAt;
          if (streamed === undefined) this.stats.offline++;
          else this.stats.streamed++;
          this.stats.waitMs += waitMs;
          this.stats.maxMs = Math.max(this.stats.maxMs, waitMs);
          if (!heard) speaker.report('音声は届きましたが、言葉を聞き取れませんでした。');
          else this.transcript(speaker, startedAt, heard);
        } catch {
          if (!speaker.signal.aborted) speaker.report('音声認識に失敗しました。');
        }
      }
    } finally {
      this.running = false;
    }
  }
}
