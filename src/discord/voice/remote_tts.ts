import type { ApiVoice } from '../../core/config.js';
import { bisectSpeech, MAX_INPUT, validText, type SpeechSplit } from './irodori.js';
import { DiscordPcm, MAX_PCM_BYTES } from './pcm.js';

// The dedicated v5-small server fixes the output rate and rejects sample_rate.
const models = [
  { id: 'irodori-tts', rate: 48_000 },
  { id: 'irodori-tts-v5-small', rate: 24_000 },
] as const;
type Model = typeof models[number];
class SplitRequired extends Error {
  constructor(readonly mode: SpeechSplit) {
    super('Voice API request failed (HTTP 400)');
  }
}

type Voice = { voice: 'custom'; caption: string } | { voice: Exclude<ApiVoice, 'custom'> };
type Synthesis = { model: Model; voice: Voice; input: string };
type Emit = (pcm: Buffer) => void;

function speechRequest({ model, voice, input }: Synthesis) {
  const params = { model: model.id, input, language: 'ja', seed: 42, response_format: 'pcm' };
  if (model.id === 'irodori-tts-v5-small') {
    return { ...params, voice: voice.voice, ...(voice.voice === 'custom' && { instruction: voice.caption }) };
  }
  return { ...params, sample_rate: model.rate, ...(voice.voice === 'custom'
    ? { voice: 'none', voice_caption: voice.caption }
    : { voice: voice.voice }) };
}

export class RemoteTTS {
  private session = new AbortController();
  private model: Model = models[0];
  readonly stream: (text: string, signal: AbortSignal, emit: Emit) => Promise<void>;
  readonly synthesize: (text: string, signal: AbortSignal) => Promise<Buffer>;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
    voice: Voice,
    private readonly request: typeof fetch = fetch,
  ) {
    const client = this.forVoice(voice);
    this.stream = client.stream;
    this.synthesize = client.synthesize;
  }

  // Presets share the model negotiated at join and the same cancellation scope.
  forVoice(voice: Voice) {
    if (voice.voice === 'custom' && !validText(voice.caption, 500)) throw new Error('Invalid voice caption');
    const stream = async (input: string, signal: AbortSignal, emit: Emit) => {
      if (!validText(input, MAX_INPUT)) throw new Error('Invalid speech text');
      const active = AbortSignal.any([signal, this.session.signal]);
      // Split requests share one 30-second budget in stereo samples.
      let size = 0;
      await this.render({ model: this.model, voice, input }, active, pcm => {
        active.throwIfAborted();
        size += pcm.length;
        if (size > 2 * MAX_PCM_BYTES) throw new Error('Invalid Irodori audio');
        emit(pcm);
      }, 0);
      active.throwIfAborted();
    };
    return {
      stream,
      synthesize: async (input: string, signal: AbortSignal) => {
        const chunks: Buffer[] = [];
        await stream(input, signal, pcm => chunks.push(pcm));
        return Buffer.concat(chunks);
      },
    };
  }

  private async read(signal: AbortSignal, receive: (chunk: Uint8Array) => void, synthesis?: Synthesis) {
    const speaking = synthesis !== undefined;
    const url = this.baseUrl + (speaking ? '/audio/speech' : '/models');
    const mime = speaking ? 'audio/pcm' : 'application/json';
    const limit = speaking ? synthesis.model.rate * 2 * 30 : 16_384;
    const deadline = AbortSignal.any([signal, this.session.signal, AbortSignal.timeout(speaking ? 180_000 : 45_000)]);
    deadline.throwIfAborted();
    let status: number | undefined;
    try {
      const response = await this.request(url, {
        method: speaking ? 'POST' : 'GET', signal: deadline, redirect: 'error', credentials: 'omit',
        headers: {
          Accept: mime,
          ...(this.apiKey ? { Authorization: 'Bearer ' + this.apiKey } : {}),
          ...(speaking ? { 'Content-Type': 'application/json' } : {}),
        },
        body: speaking ? JSON.stringify(speechRequest(synthesis)) : undefined,
      });
      status = response.status;
      const reader = response.body?.getReader();
      if (!reader) throw new Error();
      const cancel = () => { void reader.cancel().catch(() => {}); };
      deadline.addEventListener('abort', cancel, { once: true });
      try {
        deadline.throwIfAborted();
        const contentType = response.headers.get('content-type') ?? '';
        const type = contentType.split(';')[0].trim().toLowerCase();
        const rate = response.headers.get('x-sample-rate') ?? contentType.match(/;\s*rate=(\d+)/i)?.[1];
        if (speaking && rate && rate !== String(synthesis.model.rate)) throw new Error();
        const length = response.headers.get('content-length');
        const invalidInput = speaking && status === 400 && type === 'application/json';
        if (!invalidInput && (status !== 200 || type !== mime)) throw new Error();
        const maxBytes = invalidInput ? 16_384 : limit;
        if (Number(length) > maxBytes) throw new Error();
        // Also bound the decoded body when Content-Length is absent or compressed.
        const errorBody: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          deadline.throwIfAborted();
          if (done) break;
          if (!value.length) continue;
          if (size + value.length > maxBytes) throw new Error();
          if (invalidInput) errorBody.push(value);
          else receive(value);
          size += value.length;
        }
        if (length !== null && !response.headers.has('content-encoding') && size !== Number(length)) throw new Error();
        if (invalidInput) {
          const error = JSON.parse(Buffer.concat(errorBody).toString('utf8'))?.error;
          if (error?.code === 'audio_too_long') throw new SplitRequired('length');
          // irodori-cpu serve requires a registered voice for multi-sentence requests.
          if (synthesis.voice.voice === 'custom' && error?.code === 'invalid_argument' && error.param === 'voice') {
            throw new SplitRequired('sentences');
          }
          throw new Error();
        }
      } finally {
        deadline.removeEventListener('abort', cancel);
        cancel();
      }
    } catch (error) {
      deadline.throwIfAborted();
      if (error instanceof SplitRequired) throw error;
      // Neither the response nor a fetch error is safe to log.
      const cause = error instanceof Error ? error.cause : undefined;
      if (cause && typeof cause === 'object' && 'code' in cause && cause.code === 'ECONNREFUSED') {
        throw new Error('Voice API connection refused (ECONNREFUSED)');
      }
      throw new Error('Voice API request failed' + (status && status !== 200 ? ' (HTTP ' + status + ')' : ''));
    }
  }

  async ready(signal: AbortSignal) {
    const body: Uint8Array[] = [];
    await this.read(signal, chunk => body.push(chunk));
    try {
      const available = JSON.parse(Buffer.concat(body).toString('utf8'))?.data;
      const model = Array.isArray(available) && models.find(m => available.some(item => item?.id === m.id));
      if (model) {
        this.model = model;
        return;
      }
    } catch { /* Discard parse diagnostics, which can include the response body. */ }
    throw new Error('Voice API unavailable (irodori-tts)');
  }

  // Both split strategies share one recursion limit and retry only the failed input.
  private async render(synthesis: Synthesis, signal: AbortSignal, emit: Emit, depth: number): Promise<void> {
    try {
      const pcm = new DiscordPcm(synthesis.model.rate, emit);
      await this.read(signal, bytes => pcm.write(bytes), synthesis);
      pcm.finish();
    } catch (error) {
      if (!(error instanceof SplitRequired) || depth >= 2) throw error;
      const parts = bisectSpeech(synthesis.input, error.mode);
      if (!parts) throw error;
      for (const input of parts) await this.render({ ...synthesis, input }, signal, emit, depth + 1);
    }
  }

  close() {
    this.session.abort();
    this.session = new AbortController();
  }
}
