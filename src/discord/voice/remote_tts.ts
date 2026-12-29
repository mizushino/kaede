import type { ApiVoice } from '../../core/config.js';

const MAX_PCM_BYTES = 20 * 24_000 * 2;
class AudioTooLong extends Error {}

function validText(value: string, limit: number) {
  return value.trim() && value.isWellFormed() && !value.includes('\0') && Array.from(value).length <= limit;
}

// The API returns headerless 24 kHz mono PCM16LE. Insert one midpoint
// per sample and duplicate both channels, as in voice/worker.py.
function discordPcm(mono: Buffer) {
  if (!mono.length || mono.length % 2 || !mono.some(byte => byte !== 0) ||
      /^(RIFF|OggS|ID3|fLaC)/.test(mono.toString('latin1', 0, 4))) {
    throw new Error('Invalid voice API audio');
  }
  const output = Buffer.allocUnsafe(mono.length * 4);
  for (let i = 0; i < mono.length; i += 2) {
    const sample = mono.readInt16LE(i);
    const next = i + 2 < mono.length ? mono.readInt16LE(i + 2) : sample;
    const midpoint = Math.trunc((sample + next) / 2);
    output.writeInt16LE(sample, i * 4);
    output.writeInt16LE(sample, i * 4 + 2);
    output.writeInt16LE(midpoint, i * 4 + 4);
    output.writeInt16LE(midpoint, i * 4 + 6);
  }
  return output;
}

type Voice = { voice: 'custom'; instruction: string } | { voice: Exclude<ApiVoice, 'custom'> };

export class RemoteTTS {
  private session = new AbortController();

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
    private readonly voice: Voice,
    private readonly request: typeof fetch = fetch,
  ) {
    if (voice.voice === 'custom' && !validText(voice.instruction, 500)) throw new Error('Invalid voice instruction');
  }

  private async read(signal: AbortSignal, input?: string) {
    const speaking = input !== undefined;
    const url = speaking ? this.baseUrl + '/audio/speech' : new URL('/readyz', this.baseUrl).href;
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
          ...(this.voice.voice === 'custom'
            ? { model: 'qwen3-tts-1.7b-voicedesign', voice: 'custom', instruction: this.voice.instruction }
            : { model: 'qwen3-tts-1.7b-base', voice: this.voice.voice }),
          language: 'ja', seed: 42, input, response_format: 'pcm',
        }) : undefined,
      });
      status = response.status;
      const reader = response.body?.getReader();
      if (!reader) throw new Error();
      try {
        const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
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
          if (JSON.parse(data.toString('utf8', 0, size))?.error?.code === 'audio_too_long') throw new AudioTooLong();
          throw new Error();
        }
        return data.subarray(0, size);
      } finally {
        await reader.cancel();
      }
    } catch (error) {
      deadline.throwIfAborted();
      if (error instanceof AudioTooLong) throw error;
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
      if (JSON.parse(body.toString('utf8'))?.status === 'ready') return;
    } catch { /* Discard parse diagnostics, which can include the response body. */ }
    throw new Error('Voice API unavailable');
  }

  async synthesize(text: string, signal: AbortSignal) {
    if (!validText(text, 100)) throw new Error('Invalid speech text');
    return this.render(text, AbortSignal.any([signal, this.session.signal]), 0);
  }

  // An overlong generation is deterministic at a fixed seed. Shorten just
  // that input, without resubmitting the chat request or replaying any tools.
  private async render(text: string, signal: AbortSignal, depth: number): Promise<Buffer> {
    try {
      return discordPcm(await this.read(signal, text));
    } catch (error) {
      if (!(error instanceof AudioTooLong) || depth >= 2) throw error;
      const mid = text.length / 2;
      const cuts = [...new Intl.Segmenter('ja', { granularity: 'word' }).segment(text)]
        .map(s => s.index).filter(i => i > 0 && /[\p{L}\p{N}]/u.test(text.slice(0, i)) && /[\p{L}\p{N}]/u.test(text.slice(i)));
      const cut = cuts.sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid))[0];
      if (!cut) throw error;
      const first = await this.render(text.slice(0, cut).trim(), signal, depth + 1);
      const last = await this.render(text.slice(cut).trim(), signal, depth + 1);
      if (first.length + last.length > 30 * 48_000 * 4) throw error;
      return Buffer.concat([first, last]);
    }
  }

  close() {
    this.session.abort();
    this.session = new AbortController();
  }
}
