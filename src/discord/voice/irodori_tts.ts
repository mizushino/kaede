import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { logger } from '../../core/logger.js';
import { voiceGpuBackend, type VoiceGpu } from '../../core/voice_gpu.js';
import { MAX_INPUT, validText } from './irodori.js';
import { DiscordPcm, MAX_PCM_BYTES } from './pcm.js';
import { IRODORI_MODEL, type VoiceReferences } from './references.js';
import type { Synthesis } from './speech.js';
import { launchWorker, SpeechWorker, type WorkerPipe } from './worker.js';

function launchIrodori(root: string, voiceArgs: string[], gpu?: VoiceGpu) {
  const dir = path.resolve(root, '.voice/irodori');
  // A file path keeps model downloads out of the read-only worker.
  return launchWorker(root, [dir], [
    path.join(dir, gpu ? gpu + '/speech' : 'irodori-cpu'), 'worker', path.join(dir, IRODORI_MODEL),
    '--codec-decoder', 'w768-48k', ...(gpu ? ['--device', 'gpu'] : []),
    ...voiceArgs,
  ], !!gpu);
}

// irodori-cpu v0.2.1 and speech.cpp v0.20.3 both speak JSON Lines protocol 4.
const cpuReady = z.object({
  type: z.literal('ready'), protocol: z.literal(4),
  model: z.object({ name: z.literal('irodori-tts-v5-pdd4'), sample_rate: z.literal(48_000) }),
});
const gpuReady = cpuReady.extend({
  model: z.object({
    name: z.literal('Irodori-TTS-v5-Small-PDD-4step'), sample_rate: z.literal(48_000),
    device: z.string().regex(/^(?:Vulkan|CUDA)\d+$/i),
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

  private readonly gpu?: () => ReturnType<typeof launchWorker>;
  private readonly voices: Map<string, string>;

  constructor(private readonly root: string, references: VoiceReferences = {},
    launchCpu?: () => ReturnType<typeof launchWorker>,
    launchGpu?: () => ReturnType<typeof launchWorker>) {
    // Both workers parse NAME=FILE. Keep filenames, Unicode and '=' out of their IDs.
    const voices = new Map<string, string>();
    const voiceArgs = Object.entries(references).flatMap(([name, file], index) => {
      const id = 'ref' + index;
      voices.set(name, id);
      return ['--add-voice', id + '=' + file];
    });
    const backend = !launchCpu && voiceGpuBackend(root);
    const gpu = launchGpu ?? (backend ? () => launchIrodori(root, voiceArgs, backend) : undefined);
    const cpu = launchCpu ?? (() => launchIrodori(root, voiceArgs));
    super(() => !this.fallback && gpu ? gpu() : cpu());
    this.voices = voices;
    this.gpu = gpu;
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
    this.caption = undefined;
    this.fallback = false;
  }

  private description() {
    if (this.caption) return this.caption;
    const caption = readFileSync(path.join(this.root, 'voice/description.txt'), 'utf8').trim();
    if (!validText(caption, 500)) throw new Error('Invalid voice caption');
    return this.caption = caption;
  }

  private async initialize(pipe: WorkerPipe) {
    this.active = undefined;
    // A damaged custom caption must not block a registered reference.
    if (!this.voices.size) this.description();
    const gpu = this.gpu && !this.fallback;
    const ready = gpu ? gpuReady : cpuReady;
    if (!ready.safeParse(await pipe.receive()).success) throw new Error('Irodori-TTS v5 unavailable');
    this.active = gpu ? 'GPU' : 'CPU';
  }

  ready(signal: AbortSignal) {
    return this.run(signal, 45_000, async (pipe, fresh) => {
      if (fresh) await this.initialize(pipe);
    });
  }

  // Bind the voice to each request, so concurrent guilds share one worker and queue.
  forVoice(name: string): Synthesis {
    if (name === 'custom') {
      this.description();
      return this;
    }
    const voice = this.voices.get(name);
    if (!voice) throw new Error('Unknown local voice');
    return {
      synthesize: (text, signal) => this.synthesize(text, signal, voice),
      stream: (text, signal, emit) => this.stream(text, signal, emit, voice),
    };
  }

  async synthesize(text: string, signal: AbortSignal, voice = 'custom') {
    return Buffer.concat(await this.generate(text, signal, voice));
  }

  async stream(text: string, signal: AbortSignal, emit: (pcm: Buffer) => void, voice = 'custom') {
    await this.generate(text, signal, voice, emit);
  }

  private async generate(text: string, signal: AbortSignal, voice: string, emit?: (pcm: Buffer) => void) {
    if (!validText(text, MAX_INPUT)) throw new Error('Invalid speech text');
    const preset = voice === 'custom' ? { voice: 'none', voice_caption: this.description() } : { voice };
    return this.run(signal, 180_000, async (pipe, fresh, markOutput) => {
      if (fresh) await this.initialize(pipe);
      const id = String(++this.nextId);
      pipe.send({ type: 'synthesize', id, text, ...preset, language: 'ja', seed: 42 });
      // Keep buffered output local to this attempt so a retry starts cleanly.
      const chunks: Buffer[] = [];
      const pcm = new DiscordPcm(48_000, data => {
        if (emit) {
          markOutput();
          emit(data);
        } else chunks.push(data);
      });
      let seq = 0;
      let size = 0;
      for (;;) {
        const result = reply.safeParse(await pipe.receive());
        if (!result.success || result.data.id !== id) throw new Error('Irodori-TTS synthesis failed');
        const message = result.data;
        if (message.type === 'progress') continue;
        if (message.type === 'end') {
          if (message.samples * 2 !== size) throw new Error('Incomplete Irodori-TTS audio');
          pcm.finish();
          return chunks;
        }
        const chunk = Buffer.from(message.pcm, 'base64');
        size += chunk.length;
        if (message.seq !== seq++ || size > MAX_PCM_BYTES || chunk.length % 2 ||
            chunk.toString('base64') !== message.pcm) throw new Error('Invalid Irodori-TTS chunk');
        pcm.write(chunk);
      }
    });
  }
}
