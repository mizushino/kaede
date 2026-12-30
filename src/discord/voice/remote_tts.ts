import type { ApiVoice } from '../../core/config.js';
import { bisectSpeech, discordPcm, MAX_INPUT, MAX_PCM_BYTES, validText } from './irodori.js';

const model = 'irodori-tts';
class SplitRequired extends Error {}

type Voice = { voice: 'custom'; caption: string } | { voice: Exclude<ApiVoice, 'custom'> };

export class RemoteTTS {
  private session = new AbortController();

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
    private readonly voice: Voice,
    private readonly request: typeof fetch = fetch,
  ) {
    if (voice.voice === 'custom' && !validText(voice.caption, 500)) throw new Error('Invalid voice caption');
  }

  private async read(signal: AbortSignal, input?: string) {
    const speaking = input !== undefined;
    const url = this.baseUrl + (speaking ? '/audio/speech' : '/models');
    const mime = speaking ? 'audio/pcm' : 'application/json';
    const limit = speaking ? MAX_PCM_BYTES : 16_384;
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
        body: speaking ? JSON.stringify({
          model, input, language: 'ja', seed: 42, response_format: 'pcm', sample_rate: 48_000,
          ...(this.voice.voice === 'custom'
            ? { voice: 'none', voice_caption: this.voice.caption }
            : { voice: this.voice.voice }),
        }) : undefined,
      });
      status = response.status;
      const reader = response.body?.getReader();
      if (!reader) throw new Error();
      try {
        const contentType = response.headers.get('content-type') ?? '';
        const type = contentType.split(';')[0].trim().toLowerCase();
        const rate = response.headers.get('x-sample-rate') ?? contentType.match(/;\s*rate=(\d+)/i)?.[1];
        if (speaking && rate && rate !== '48000') throw new Error();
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
          if (error?.code === 'audio_too_long' || (this.voice.voice === 'custom' &&
              error?.code === 'invalid_argument' && error.param === 'voice' && /[。！？!?\n]\s*\S/u.test(input))) {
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
      const models = JSON.parse(body.toString('utf8'))?.data;
      if (Array.isArray(models) && models.some(item => item?.id === model)) return;
    } catch { /* Discard parse diagnostics, which can include the response body. */ }
    throw new Error('Voice API unavailable (irodori-tts)');
  }

  async synthesize(text: string, signal: AbortSignal) {
    if (!validText(text, MAX_INPUT)) throw new Error('Invalid speech text');
    return this.render(text, AbortSignal.any([signal, this.session.signal]), 0);
  }

  // An overlong generation is deterministic at a fixed seed. Shorten just
  // that input, without resubmitting the chat request or replaying any tools.
  private async render(text: string, signal: AbortSignal, depth: number): Promise<Buffer> {
    try {
      return discordPcm(await this.read(signal, text));
    } catch (error) {
      if (!(error instanceof SplitRequired) || depth >= 2) throw error;
      const parts = bisectSpeech(text);
      if (!parts) throw error;
      const first = await this.render(parts[0], signal, depth + 1);
      const last = await this.render(parts[1], signal, depth + 1);
      if (first.length + last.length > 2 * MAX_PCM_BYTES) throw error;
      return Buffer.concat([first, last]);
    }
  }

  close() {
    this.session.abort();
    this.session = new AbortController();
  }
}
