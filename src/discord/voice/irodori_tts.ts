import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { discordPcm, MAX_INPUT, MAX_PCM_BYTES, validText } from './irodori.js';
import { launchWorker, SpeechWorker, type WorkerPipe } from './worker.js';

const model = 'Irodori-TTS-1.3B-PDD-4step-v5-Q8_0.gguf';

function launchIrodori(root: string) {
  const dir = path.resolve(root, '.voice/irodori');
  // A file path keeps model downloads out of the read-only worker.
  return launchWorker(root, [dir], [
    path.join(dir, 'irodori-cpu'), 'worker', path.join(dir, model), '--codec-decoder', 'w768-48k',
  ]);
}

// irodori-cpu v0.2.1, JSON Lines protocol 4. Never log raw errors or audio.
const ready = z.object({
  type: z.literal('ready'), protocol: z.literal(4),
  model: z.object({ name: z.literal('irodori-tts-v5-pdd4'), sample_rate: z.literal(48_000) }),
});
const reply = z.discriminatedUnion('type', [
  z.object({ type: z.literal('chunk'), id: z.string(), seq: z.int(), pcm: z.string().min(4).max(128_000) }),
  z.object({ type: z.literal('end'), id: z.string(), samples: z.int(), stop: z.literal('complete') }),
]);

export class IrodoriTTS extends SpeechWorker {
  private nextId = 0;
  private caption?: string;

  constructor(private readonly root: string, launch = () => launchIrodori(root)) {
    super(launch);
  }

  private async initialize(pipe: WorkerPipe) {
    const caption = readFileSync(path.join(this.root, 'voice/description.txt'), 'utf8').trim();
    if (!validText(caption, 500)) throw new Error('Invalid voice caption');
    if (!ready.safeParse(await pipe.receive()).success) throw new Error('Irodori-TTS v5 unavailable');
    this.caption = caption;
  }

  ready(signal: AbortSignal) {
    return this.run(signal, 45_000, async (pipe, fresh) => {
      if (fresh) await this.initialize(pipe);
    });
  }

  async synthesize(text: string, signal: AbortSignal) {
    if (!validText(text, MAX_INPUT)) throw new Error('Invalid speech text');
    return this.run(signal, 180_000, async (pipe, fresh) => {
      if (fresh) await this.initialize(pipe);
      const id = String(++this.nextId);
      pipe.send({ type: 'synthesize', id, text, voice: 'none', voice_caption: this.caption, language: 'ja', seed: 42 });
      const chunks: Buffer[] = [];
      let size = 0;
      for (;;) {
        const result = reply.safeParse(await pipe.receive());
        if (!result.success || result.data.id !== id) throw new Error('Irodori-TTS synthesis failed');
        const message = result.data;
        if (message.type === 'end') {
          if (message.samples * 2 !== size) throw new Error('Incomplete Irodori-TTS audio');
          return discordPcm(Buffer.concat(chunks, size));
        }
        const chunk = Buffer.from(message.pcm, 'base64');
        size += chunk.length;
        if (message.seq !== chunks.length || size > MAX_PCM_BYTES || chunk.length % 2 ||
            chunk.toString('base64') !== message.pcm) throw new Error('Invalid Irodori-TTS chunk');
        chunks.push(chunk);
      }
    });
  }
}
