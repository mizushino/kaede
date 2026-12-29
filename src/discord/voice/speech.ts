import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { apiVoice, voiceApiBaseUrl, type ApiVoice } from '../../core/config.js';
import { RemoteTTS } from './remote_tts.js';

export interface Speech {
  readonly remoteVoice?: ApiVoice;
  forVoice?(voice: ApiVoice): Pick<Speech, 'synthesize'>;
  ready(signal: AbortSignal): Promise<void>;
  transcribe(pcm: Buffer, signal: AbortSignal): Promise<string>;
  synthesize(text: string, signal: AbortSignal): Promise<Buffer>;
  close(): void;
}

// Drop the bot's environment and reapply Landlock with no writable roots.
// Only the voice code, models and virtualenv are needed for local inference.
export function launchSpeech(root = process.cwd(), asrOnly = false) {
  const read = ['voice', '.voice'].map(dir => path.resolve(root, dir));
  return spawn('/usr/bin/python3', [
    '-I', '-S', path.resolve(root, 'scripts/restrict-writes.py'), JSON.stringify({ roots: [], read }),
    path.join(read[1], 'venv/bin/python'), '-I', '-B', path.join(read[0], 'worker.py'),
    ...(asrOnly ? ['--asr-only'] : []),
  ], {
    cwd: root, stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', OPENBLAS_NUM_THREADS: '1' },
  });
}

export function createLocalSpeech(root: string, asrOnly: boolean) {
  return new LocalSpeech(() => launchSpeech(root, asrOnly));
}

// In remote mode only the spoken reply and its voice settings leave the
// speech subsystem. User audio always goes to the local recognition worker.
export function createSpeech(env: NodeJS.ProcessEnv = process.env, root = process.cwd()): Speech {
  if (!env.VOICE_API_BASE_URL) return createLocalSpeech(root, false);
  const base = voiceApiBaseUrl(env.VOICE_API_BASE_URL);
  const asr = createLocalSpeech(root, true);
  // The bot removes the key from its environment immediately after startup.
  const apiKey = env.VOICE_API_KEY;
  const clients = new Map<ApiVoice, RemoteTTS>();
  function forVoice(voice: ApiVoice) {
    let client = clients.get(voice);
    if (!client) {
      client = new RemoteTTS(base, apiKey, voice === 'custom'
        ? { voice, instruction: readFileSync(path.join(root, 'voice/description.txt'), 'utf8').trim() }
        : { voice });
      clients.set(voice, client);
    }
    return client;
  }
  const remoteVoice = apiVoice.parse(env.VOICE_API_VOICE ?? 'custom');
  const tts = forVoice(remoteVoice);
  return {
    remoteVoice, forVoice,
    async ready(signal) {
      await Promise.all([asr.ready(signal), tts.ready(signal)]);
    },
    transcribe: (pcm, signal) => asr.transcribe(pcm, signal),
    synthesize: (text, signal) => tts.synthesize(text, signal),
    close() {
      for (const client of clients.values()) client.close();
      asr.close();
    },
  };
}

// One warm worker per bot. Serialize calls from different guilds so
// a response always belongs to the outstanding request. Abort discards the
// whole pipe, including any partially generated speech.
export class LocalSpeech implements Speech {
  private worker?: ReturnType<LocalSpeech['open']>;
  private tail = Promise.resolve();

  constructor(private readonly launch = launchSpeech) {}

  private open() {
    const child = this.launch();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const worker = { child, lines, replies: lines[Symbol.asyncIterator]() };
    const closed = () => {
      lines.close();
      if (this.worker === worker) this.worker = undefined;
    };
    child.once('error', closed);
    child.once('close', closed);
    child.stdin.on('error', () => child.kill('SIGKILL'));
    lines.on('error', () => child.kill('SIGKILL'));
    return worker;
  }

  private request(op: string, signal: AbortSignal, data?: string) {
    const next = this.tail.then(async () => {
      signal.throwIfAborted();
      const worker = this.worker ??= this.open();
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(op === 'tts' ? 180_000 : 45_000)]);
      const abort = () => this.close();
      deadline.addEventListener('abort', abort, { once: true });
      try {
        worker.child.stdin.write(JSON.stringify({ op, data }) + '\n');
        const { value, done } = await worker.replies.next();
        deadline.throwIfAborted();
        if (done) throw new Error('Speech worker stopped');
        const result: unknown = JSON.parse(value);
        if (typeof result !== 'string') throw new Error('Speech inference failed');
        return result;
      } catch (error) {
        this.close();
        throw error;
      } finally {
        deadline.removeEventListener('abort', abort);
      }
    });
    this.tail = next.then(() => {}, () => {});
    return next;
  }

  async ready(signal: AbortSignal) {
    if (await this.request('ready', signal) !== 'ready') throw new Error('Speech worker unavailable');
  }

  transcribe(pcm: Buffer, signal: AbortSignal) {
    return this.request('asr', signal, pcm.toString('base64'));
  }

  async synthesize(text: string, signal: AbortSignal) {
    const pcm = Buffer.from(await this.request('tts', signal, text), 'base64');
    if (!pcm.length || pcm.length % 4 || pcm.length > 30 * 48000 * 4) throw new Error('Invalid speech output');
    return pcm;
  }

  close() {
    const worker = this.worker;
    this.worker = undefined;
    worker?.lines.close();
    worker?.child.kill('SIGKILL');
  }
}
