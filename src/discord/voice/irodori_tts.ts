import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { logger } from '../../core/logger.js';
import { hasVulkanWorker } from '../../core/voice_gpu.js';
import { discordPcm, MAX_INPUT, MAX_PCM_BYTES, validText } from './irodori.js';
import { launchWorker, SpeechWorker, type WorkerPipe } from './worker.js';

const model = 'Irodori-TTS-1.3B-PDD-4step-v5-Q8_0.gguf';

function launchIrodori(root: string, gpu: boolean) {
  const dir = path.resolve(root, '.voice/irodori');
  // A file path keeps model downloads out of the read-only worker.
  return launchWorker(root, [dir], [
    path.join(dir, gpu ? 'vulkan/speech' : 'irodori-cpu'), 'worker', path.join(dir, model),
    '--codec-decoder', 'w768-48k', ...(gpu ? ['--device', 'gpu'] : []),
  ], gpu);
}

function gpuLauncher(root: string) {
  // The device nodes are only a hint. Let Vulkan load and warm up the actual
  // model before reporting GPU support. Avoid slow CPU emulation on headless hosts.
  if (hasVulkanWorker(root)) return () => launchIrodori(root, true);
}

// irodori-cpu v0.2.1 and speech.cpp v0.20.3 both speak JSON Lines protocol 4.
const cpuReady = z.object({
  type: z.literal('ready'), protocol: z.literal(4),
  model: z.object({ name: z.literal('irodori-tts-v5-pdd4'), sample_rate: z.literal(48_000) }),
});
const gpuReady = cpuReady.extend({
  model: z.object({
    name: z.literal('Irodori-TTS-v5-Small-PDD-4step'), sample_rate: z.literal(48_000),
    device: z.string().regex(/^Vulkan\d+$/i),
  }),
});
const reply = z.discriminatedUnion('type', [
  z.object({ type: z.literal('progress'), id: z.string(), done: z.number().min(0).max(1) }),
  z.object({ type: z.literal('chunk'), id: z.string(), seq: z.int(), pcm: z.string().min(4).max(4 * Math.ceil(MAX_PCM_BYTES / 3)) }),
  z.object({ type: z.literal('end'), id: z.string(), samples: z.int(), stop: z.literal('complete') }),
]);

export class IrodoriTTS extends SpeechWorker {
  private nextId = 0;
  private caption?: string;
  private fallback = false;
  private active?: 'GPU' | 'CPU';

  constructor(private readonly root: string, launchCpu?: () => ReturnType<typeof launchWorker>,
    private readonly gpu = launchCpu ? undefined : gpuLauncher(root)) {
    const cpu = launchCpu ?? (() => launchIrodori(root, false));
    super(() => !this.fallback && gpu ? gpu() : cpu());
  }

  get device() {
    return this.worker ? this.active : undefined;
  }

  protected override switchToFallback() {
    if (!this.gpu || this.fallback) return false;
    this.fallback = true;
    logger.warn('[Voice] Irodori-TTS の GPU 版を利用できないため、CPU 版に切り替えます。');
    return true;
  }

  override close() {
    super.close();
    this.active = undefined;
    this.fallback = false;
  }

  private async initialize(pipe: WorkerPipe) {
    this.active = undefined;
    const caption = readFileSync(path.join(this.root, 'voice/description.txt'), 'utf8').trim();
    if (!validText(caption, 500)) throw new Error('Invalid voice caption');
    const gpu = this.gpu && !this.fallback;
    const ready = gpu ? gpuReady : cpuReady;
    if (!ready.safeParse(await pipe.receive()).success) throw new Error('Irodori-TTS v5 unavailable');
    this.active = gpu ? 'GPU' : 'CPU';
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
        if (message.type === 'progress') continue;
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
