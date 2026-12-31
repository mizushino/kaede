export const MAX_PCM_BYTES = 30 * 48_000 * 2; // 30 seconds of 48 kHz mono PCM16
export const OUTPUT_FRAME = 960 * 2 * 2; // 20 ms of 48 kHz stereo PCM16

// One decoder per synthesis. HTTP reads can split even a single PCM16 sample.
export class DiscordPcm {
  private bytes = 0;
  private pending: Buffer = Buffer.alloc(0);
  private audible = false;

  constructor(private readonly rate: 24_000 | 48_000, private readonly emit: (pcm: Buffer) => void) {}

  write(bytes: Uint8Array) {
    this.bytes += bytes.length;
    if (this.bytes > this.rate * 2 * 30) throw new Error('Invalid Irodori audio');
    const mono = this.pending.length ? Buffer.concat([this.pending, bytes])
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.convert(mono, false);
  }

  finish() {
    if (this.bytes % 2) throw new Error('Invalid Irodori audio');
    this.convert(this.pending, true);
    if (!this.audible) throw new Error('Invalid Irodori audio');
  }

  private convert(mono: Buffer, final: boolean) {
    if (!this.audible) {
      // Check container signatures before forwarding anything. Count leading
      // silence without starting playback for a completely silent response.
      if (!final && this.bytes < 4) {
        this.pending = Buffer.from(mono);
        return;
      }
      if (mono.length === this.bytes && /^(RIFF|OggS|ID3|fLaC)/.test(mono.toString('latin1', 0, 4))) {
        throw new Error('Invalid Irodori audio');
      }
      this.pending = Buffer.alloc(0);
      if (!mono.some(byte => byte !== 0)) return;
      if (mono.length < this.bytes) mono = Buffer.concat([Buffer.alloc(this.bytes - mono.length), mono]);
      this.audible = true;
    }

    // At 24 kHz, keep the last sample until its neighbour arrives so the
    // interpolated midpoint is identical across arbitrary read boundaries.
    const factor = 48_000 / this.rate;
    const end = Math.max(0, mono.length - mono.length % 2 - (!final && factor === 2 ? 2 : 0));
    this.pending = Buffer.from(mono.subarray(end));
    if (!end) return;
    const output = Buffer.allocUnsafe(end * 2 * factor);
    for (let i = 0; i < end; i += 2) {
      const sample = mono.readInt16LE(i);
      const offset = i * 2 * factor;
      output.writeInt16LE(sample, offset);
      output.writeInt16LE(sample, offset + 2);
      if (factor === 2) {
        const next = i + 2 < mono.length ? mono.readInt16LE(i + 2) : sample;
        const midpoint = Math.trunc((sample + next) / 2);
        output.writeInt16LE(midpoint, offset + 4);
        output.writeInt16LE(midpoint, offset + 6);
      }
    }
    this.emit(output);
  }
}

// A phrase or a network read can end halfway through an Opus frame. Pad
// only the very end of the reply, so each boundary adds no extra silence.
async function* splitFrames(pcm: Buffer | AsyncIterable<Buffer>) {
  let frame = Buffer.alloc(OUTPUT_FRAME);
  let used = 0;
  let received = false;
  for await (const chunk of Buffer.isBuffer(pcm) ? [pcm] : pcm) {
    if (!chunk.length || chunk.length % 4) throw new Error('Invalid voice output');
    received = true;
    for (let offset = 0; offset < chunk.length;) {
      const copied = chunk.copy(frame, used, offset);
      used += copied;
      offset += copied;
      if (used === OUTPUT_FRAME) {
        yield frame;
        frame = Buffer.alloc(OUTPUT_FRAME);
        used = 0;
      }
    }
  }
  if (!received) throw new Error('Invalid voice output');
  if (used) yield frame;
}

const LEAD_FRAMES = 3; // Keep 60 ms before the first sound, including soft consonants.
const MAX_TRIM_FRAMES = 15; // At most 300 ms of generated padding.

// Irodori's leading silence can contain low-level noise. Protect even brief
// peaks and check both channels independently, before the user's volume gain.
function quietFrame(frame: Buffer) {
  let left = 0, right = 0;
  for (let i = 0; i < frame.length; i += 4) {
    const l = frame.readInt16LE(i), r = frame.readInt16LE(i + 2);
    if (Math.abs(l) >= 80 || Math.abs(r) >= 80) return false;
    left += l * l;
    right += r * r;
  }
  return Math.max(left, right) < (frame.length / 4) * 8 ** 2; // RMS below 8 on PCM16.
}

export async function* playbackFrames(pcm: Buffer | AsyncIterable<Buffer>) {
  // Inspect only the start of the whole reply. Leave long pauses and audio
  // without a clear onset intact, and never wait for the end of synthesis.
  let leading: Buffer[] | undefined = [];
  for await (const frame of splitFrames(pcm)) {
    if (leading) {
      if (!quietFrame(frame)) {
        yield* leading.slice(-LEAD_FRAMES);
      } else if (leading.length < LEAD_FRAMES + MAX_TRIM_FRAMES) {
        leading.push(frame);
        continue;
      } else {
        yield* leading;
      }
      leading = undefined;
    }
    yield frame;
  }
  if (leading) yield* leading;
}

// Discord starts its 20 ms clock as soon as the first packet is readable.
// Build a small reserve *after* trimming, so leading silence cannot fill it.
const START_FRAMES = 12;
const MAX_START_WAIT_MS = 160;
const REFILL_FRAMES = 6;
const MAX_REFILL_WAIT_MS = 80;

export async function* bufferedPlaybackFrames(
  pcm: Buffer | AsyncIterable<Buffer>, signal: AbortSignal, starved?: () => boolean,
) {
  const frames = playbackFrames(pcm);
  if (Buffer.isBuffer(pcm)) return yield* frames;

  let first = true;
  let pending: ReturnType<typeof frames.next> | undefined;
  try {
    for (;;) {
      signal.throwIfAborted();
      // A read racing the timer still owns the next frame. Consume it exactly once.
      const frame = await (pending ?? frames.next());
      pending = undefined;
      signal.throwIfAborted();
      if (frame.done) return;
      if (!first && !starved?.()) {
        yield frame.value;
        continue;
      }

      // On a mid-sentence underrun, let a burst of late data catch up before
      // resuming. Do not alternate isolated packets with more silence.
      const prefix = [frame.value];
      const target = first ? START_FRAMES : REFILL_FRAMES;
      const ready = Promise.withResolvers<void>();
      const release = () => ready.resolve();
      const timer = setTimeout(release, first ? MAX_START_WAIT_MS : MAX_REFILL_WAIT_MS);
      signal.addEventListener('abort', release, { once: true });
      try {
        while (prefix.length < target) {
          pending = frames.next();
          const more = await Promise.race([pending, ready.promise]);
          signal.throwIfAborted();
          if (!more) break;
          pending = undefined;
          if (more.done) break;
          prefix.push(more.value);
        }
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', release);
      }
      first = false;
      yield* prefix;
    }
  } finally {
    const closed = frames.return();
    // A blocked input may not observe cancellation until its next packet.
    if (signal.aborted && pending) void closed.catch(() => {});
    else await closed;
  }
}
