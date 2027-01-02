import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ReadableStream } from 'node:stream/web';
import { apiVoice, voiceApiBaseUrl, type ApiVoice } from '../../core/config.js';
import { localVoiceModel } from '../../core/voice_model.js';
import { IrodoriTTS } from './irodori_tts.js';
import { OUTPUT_FRAME } from './pcm.js';
import type { VoiceReferences } from './references.js';
import { launchWorker, SpeechWorker, type WorkerPipe } from './worker.js';
import { RemoteTTS } from './remote_tts.js';

// A stream belongs to one utterance. Only finish returns an authoritative transcript.
export interface Recognition {
  push(pcm: Buffer, preview?: boolean): void;
  finish(): Promise<string | undefined>;
  cancel(): void;
}

export interface Synthesis {
  stream(text: string, signal: AbortSignal, emit: (pcm: Buffer) => void): Promise<void>;
  synthesize(text: string, signal: AbortSignal): Promise<Buffer>;
}

export interface Speech extends Synthesis {
  readonly remoteVoice?: ApiVoice;
  readonly localVoices?: readonly string[];
  readonly localModel?: string;
  readonly localDevice?: 'CPU' | 'GPU';
  forVoice(voice: string): Synthesis;
  ready(signal: AbortSignal): Promise<void>;
  startRecognition?(signal: AbortSignal, sentence?: (prefix: string) => void): Recognition | undefined;
  transcribe(pcm: Buffer, signal: AbortSignal): Promise<string>;
  close(): void;
}

// Start each request when the previous synthesis finishes. Only the current
// phrase and one successor can be buffered, each capped at 30 seconds by TTS.
export async function* streamReply(
  tts: Synthesis, phrases: string[], signal: AbortSignal, opening?: { replaceTail?: (rest: string[]) => void },
) {
  if (!phrases.length) return;
  function prepare(text: string, previous?: Promise<number>) {
    const cancel = new AbortController();
    const active = AbortSignal.any([signal, cancel.signal]);
    let done!: Promise<number>;
    const audio = new ReadableStream<Buffer>({
      start(controller) {
        const generate = async (offset: number) => {
          active.throwIfAborted();
          // Tiny reads can finish a frame begun by a previous read or phrase.
          // Batch them only until the player has one more complete frame.
          const parts: Buffer[] = [];
          let size = 0;
          function flush() {
            controller.enqueue(parts.length === 1 ? parts[0] : Buffer.concat(parts, size));
            offset = (offset + size) % OUTPUT_FRAME;
            parts.length = size = 0;
          }
          await tts.stream(text, active, pcm => {
            active.throwIfAborted();
            parts.push(pcm);
            size += pcm.length;
            if (offset + size >= OUTPUT_FRAME) flush();
          });
          if (size) flush();
          controller.close();
          return offset;
        };
        done = previous ? previous.then(generate) : generate(0);
        return done.then(() => {});
      },
    });
    return { audio, done, cancel };
  }
  let current = prepare(phrases[0]);
  for (let i = 1; ; ++i) {
    let next = phrases[i] ? prepare(phrases[i], current.done) : undefined;
    // While the player is still reading the opening, its successor is
    // speculative. A revision can replace it without restarting the player.
    if (i === 1 && opening) opening.replaceTail = rest => {
      next?.cancel.abort();
      phrases = [phrases[0], ...rest];
      next = rest.length ? prepare(rest[0], current.done) : undefined;
    };
    try {
      yield* current.audio;
    } finally {
      if (i === 1 && opening) opening.replaceTail = undefined;
    }
    if (!next) return;
    current = next;
  }
}

export function createLocalASR(root = process.cwd()) {
  const code = path.resolve(root, 'voice');
  const models = path.resolve(root, '.voice');
  return new LocalASR(() => launchWorker(root, [code, models], [
    path.join(models, 'venv/bin/python'), '-I', '-B', path.join(code, 'worker.py'),
  ]));
}

// User audio always goes to the local recognition worker. Only the generated
// reply and voice settings go to the synthesis worker or configured API.
export function createSpeech(env: NodeJS.ProcessEnv = process.env, root = process.cwd(), references?: VoiceReferences): Speech {
  const asr = createLocalASR(root);
  // Only the launcher populates this variable, after discarding inherited settings.
  const local: VoiceReferences = env.VOICE_API_BASE_URL ? {} :
    references ?? JSON.parse(env.KAEDE_VOICE_REFERENCES ?? '{}');
  const localVoices = Object.keys(local);
  const tts = env.VOICE_API_BASE_URL
    ? remoteSynthesis(voiceApiBaseUrl(env.VOICE_API_BASE_URL), env, root)
    : new IrodoriTTS(root, local, localVoiceModel(env));
  return {
    ...('remoteVoice' in tts ? { remoteVoice: tts.remoteVoice } : localVoices.length ? { localVoices } : {}),
    // Even a local installation with only "custom" must validate its caption.
    forVoice: voice => tts.forVoice(voice),
    localModel: tts instanceof IrodoriTTS ? tts.model.label : undefined,
    get localDevice() { return tts instanceof IrodoriTTS ? tts.device : undefined; },
    async ready(signal) {
      await Promise.all([asr.ready(signal), tts.ready(signal)]);
    },
    startRecognition: (signal, sentence) => asr.startRecognition(signal, sentence),
    transcribe: (pcm, signal) => asr.transcribe(pcm, signal),
    stream: (text, signal, emit) => tts.stream(text, signal, emit),
    synthesize: (text, signal) => tts.synthesize(text, signal),
    close() {
      tts.close();
      asr.close();
    },
  };
}

function remoteSynthesis(base: string, env: NodeJS.ProcessEnv, root: string) {
  function preset(voice: ApiVoice) {
    return voice === 'custom'
      ? { voice, caption: readFileSync(path.join(root, 'voice/description.txt'), 'utf8').trim() } as const
      : { voice } as const;
  }
  const remoteVoice = apiVoice.parse(env.VOICE_API_VOICE ?? 'custom');
  const tts = new RemoteTTS(base, env.VOICE_API_KEY, preset(remoteVoice));
  const clients = new Map<ApiVoice, Synthesis>([[remoteVoice, tts]]);
  function forVoice(name: string) {
    const voice = apiVoice.parse(name);
    let client = clients.get(voice);
    if (!client) {
      client = tts.forVoice(preset(voice));
      clients.set(voice, client);
    }
    return client;
  }
  return {
    remoteVoice, forVoice,
    ready: (signal: AbortSignal) => tts.ready(signal),
    stream: tts.stream,
    synthesize: tts.synthesize,
    close: () => tts.close(),
  };
}

export class LocalASR extends SpeechWorker<boolean> {
  private nextId = 0;

  // Called inside the serialized pipe queue. Each worker negotiates once,
  // including a replacement opened by an offline fallback during a call.
  protected async initialize(pipe: WorkerPipe) {
    pipe.send({ op: 'ready' });
    if (await pipe.receive() !== 'ready' || this.worker !== pipe) throw new Error('Speech worker unavailable');
    pipe.send({ op: 'asr_stream_ready' });
    const status = await pipe.receive();
    if (this.worker !== pipe || (status !== 'ready' && status !== 'unavailable')) {
      throw new Error('Speech worker unavailable');
    }
    return status === 'ready';
  }

  private async request(op: string, signal: AbortSignal, data?: string, stream?: { id: string; valid(): boolean }) {
    const result = await this.run(signal, 45_000, async pipe => {
      pipe.send({ op, data, id: stream?.id });
      const reply = await pipe.receive();
      // Python returns null for a single failed inference. The pipe remains
      // synchronized, so report it outside run() without discarding peers.
      if (reply !== null && typeof reply !== 'string') throw new Error('Invalid speech worker response');
      return reply;
    }, stream);
    if (typeof result !== 'string') throw new Error('Speech inference failed');
    return result;
  }

  startRecognition(signal: AbortSignal, sentence?: (prefix: string) => void): Recognition | undefined {
    const worker = this.worker;
    if (!worker?.status || signal.aborted) return;
    let closed = false, finishing = false, pending = 0;
    let latestPreview: Promise<string> | undefined;
    let emitted = '';
    const id = String(++this.nextId);
    const current = () => this.worker === worker;
    const stream = { id, valid: () => !closed && current() };
    const close = (discard: boolean) => {
      if (closed) return;
      closed = true;
      latestPreview = undefined;
      signal.removeEventListener('abort', cancel);
      // Discard only this speaker's state. Never launch a worker for cleanup.
      if (discard && current()) void this.request('asr_cancel', new AbortController().signal, undefined,
        { id, valid: current }).catch(() => {});
    };
    const cancel = () => close(true);
    signal.addEventListener('abort', cancel, { once: true });
    return {
      push: (pcm, preview = false) => {
        if (closed || finishing) return;
        // Shed speculative work rather than letting slow inference block all callers.
        if (++pending > 8) return cancel();
        const request = this.request(preview ? 'asr_preview' : 'asr_push', signal, pcm.toString('base64'), stream);
        // Replace the promise on push so a late preview cannot overwrite resumed speech.
        latestPreview = preview ? request : undefined;
        void request.then(result => {
          if (preview || result === 'ok' || closed || finishing || !current()) return;
          if (!result.startsWith('partial:')) return cancel();
          if (!sentence) return;
          const text = result.slice(8);
          const stop = text.search(/[。｡！？!?][^。｡！？!?]*$/u);
          if (stop < 0) return;
          const prefix = text.slice(0, stop + 1).trim();
          if (prefix === emitted || !/[\p{L}\p{N}]/u.test(prefix)) return;
          emitted = prefix;
          sentence(prefix);
        }).catch(cancel)
          .finally(() => { pending--; });
      },
      finish: async () => {
        if (closed || finishing) return;
        finishing = true;
        const preview = latestPreview;
        try {
          // A preview already includes the end padding. Don't queue its result
          // behind another speaker's inference. Only cleanup needs the worker.
          const text = await (preview ?? this.request('asr_finish', signal, '', stream));
          if (!closed && current()) return text;
        } catch {
          // The caller still has all the PCM for one offline attempt.
          cancel();
        } finally {
          close(!!preview);
        }
      },
      cancel,
    };
  }

  transcribe(pcm: Buffer, signal: AbortSignal) {
    return this.request('asr', signal, pcm.toString('base64'));
  }
}
