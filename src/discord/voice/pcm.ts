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
export async function* playbackFrames(pcm: Buffer | AsyncIterable<Buffer>) {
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
