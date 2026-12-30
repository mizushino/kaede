import type { ApiVoice } from '../../core/config.js';
import { bisectSpeech, discordPcm, MAX_INPUT, MAX_PCM_BYTES, validText } from './irodori.js';

// The dedicated v5-small server fixes the output rate and rejects sample_rate.
const models = [
  { id: 'irodori-tts', rate: 48_000 },
  { id: 'irodori-tts-v5-small', rate: 24_000 },
] as const;
type Model = typeof models[number];
class SplitRequired extends Error {}

type Voice = { voice: 'custom'; caption: string } | { voice: Exclude<ApiVoice, 'custom'> };
type Synthesis = { model: Model; voice: Voice; input: string };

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
  readonly synthesize: (text: string, signal: AbortSignal) => Promise<Buffer>;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
    voice: Voice,
    private readonly request: typeof fetch = fetch,
  ) {
    this.synthesize = this.forVoice(voice).synthesize;
  }

  // Presets share the model negotiated at join and the same cancellation scope.
  forVoice(voice: Voice) {
    if (voice.voice === 'custom' && !validText(voice.caption, 500)) throw new Error('Invalid voice caption');
    return {
      synthesize: async (input: string, signal: AbortSignal) => {
        if (!validText(input, MAX_INPUT)) throw new Error('Invalid speech text');
        return this.render({ model: this.model, voice, input }, AbortSignal.any([signal, this.session.signal]), 0);
      },
    };
  }

  private async read(signal: AbortSignal, synthesis?: Synthesis) {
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
      try {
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
        const data = Buffer.allocUnsafe(maxBytes);
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          deadline.throwIfAborted();
          if (done) break;
          if (size + value.length > maxBytes) throw new Error();
          data.set(value, size);
          size += value.length;
        }
        if (length !== null && !response.headers.has('content-encoding') && size !== Number(length)) throw new Error();
        if (invalidInput) {
          const error = JSON.parse(data.toString('utf8', 0, size))?.error;
          // irodori-cpu serve requires a registered voice for multi-sentence requests.
          if (error?.code === 'audio_too_long' || (synthesis.voice.voice === 'custom' &&
              error?.code === 'invalid_argument' && error.param === 'voice' && /[。！？!?\n]\s*\S/u.test(synthesis.input))) {
            throw new SplitRequired();
          }
          throw new Error();
        }
        return data.subarray(0, size);
      } finally {
        await reader.cancel();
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
    const body = await this.read(signal);
    try {
      const available = JSON.parse(body.toString('utf8'))?.data;
      const model = Array.isArray(available) && models.find(m => available.some(item => item?.id === m.id));
      if (model) {
        this.model = model;
        return;
      }
    } catch { /* Discard parse diagnostics, which can include the response body. */ }
    throw new Error('Voice API unavailable (irodori-tts)');
  }

  // An overlong generation is deterministic at a fixed seed. Shorten just
  // that input, without resubmitting the chat request or replaying any tools.
  private async render(synthesis: Synthesis, signal: AbortSignal, depth: number): Promise<Buffer> {
    try {
      return discordPcm(await this.read(signal, synthesis), synthesis.model.rate);
    } catch (error) {
      if (!(error instanceof SplitRequired) || depth >= 2) throw error;
      const parts = bisectSpeech(synthesis.input);
      if (!parts) throw error;
      const first = await this.render({ ...synthesis, input: parts[0] }, signal, depth + 1);
      const last = await this.render({ ...synthesis, input: parts[1] }, signal, depth + 1);
      if (first.length + last.length > 2 * MAX_PCM_BYTES) throw error;
      return Buffer.concat([first, last]);
    }
  }

  close() {
    this.session.abort();
    this.session = new AbortController();
  }
}
