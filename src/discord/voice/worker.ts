import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';

// Drop the bot's environment and reapply Landlock with no writable roots.
// execv replaces the guard, so cancellation kills the inference process itself.
export function launchWorker(root: string, read: string[], command: string[], voiceGpu = false) {
  return spawn('/usr/bin/python3', [
    '-I', '-S', path.resolve(root, 'scripts/restrict-writes.py'), JSON.stringify({ roots: [], read, voiceGpu }),
    ...command,
  ], {
    cwd: root, stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', OPENBLAS_NUM_THREADS: '1' },
  });
}

export interface WorkerPipe {
  send(message: object): void;
  receive(): Promise<unknown>;
}

// Each model has its own queue. Serialize calls across guilds on the same
// pipe, but never block recognition on synthesis or lose ASR state on interrupt.
export abstract class SpeechWorker<Status extends boolean | string> {
  private tail = Promise.resolve();
  private session = new AbortController();
  private readonly waiting = new Set<() => void>();
  protected worker?: WorkerPipe & { status?: Status; close(): void };

  constructor(private readonly launch: () => ReturnType<typeof launchWorker>) {}

  protected switchToFallback() { return false; }

  protected abstract initialize(pipe: WorkerPipe): Promise<Status>;

  async ready(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.worker?.status !== undefined) return;
    // A joining guild owns its wait, while every guild shares the startup.
    const wait = Promise.withResolvers<void>();
    const probe = new AbortController();
    const cancel = () => wait.reject(signal.reason);
    this.waiting.add(wait.resolve);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const startup = this.run(AbortSignal.any([signal, probe.signal]), 45_000, async () => {}, 'startup');
      await Promise.race([startup, wait.promise]);
      signal.throwIfAborted();
    } finally {
      // A request ahead of this probe may already have started the worker.
      // Skip the queued probe even if that worker later exits.
      probe.abort();
      this.waiting.delete(wait.resolve);
      signal.removeEventListener('abort', cancel);
    }
  }

  private open() {
    const child = this.launch();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const replies = lines[Symbol.asyncIterator]();
    const worker = {
      send(message: object) { child.stdin.write(JSON.stringify(message) + '\n'); },
      async receive(): Promise<unknown> {
        const { value, done } = await replies.next();
        if (done) throw new Error('Speech worker stopped');
        try { return JSON.parse(value); }
        catch { throw new Error('Invalid speech worker response'); }
      },
      close() {
        lines.close();
        if (!child.killed) child.kill('SIGKILL');
      },
    };
    const closed = () => {
      lines.close();
      if (this.worker === worker) this.worker = undefined;
    };
    child.once('error', closed);
    child.once('close', closed);
    child.stdin.on('error', worker.close);
    lines.on('error', worker.close);
    return worker;
  }

  protected run<T>(signal: AbortSignal, timeoutMs: number,
    exchange: (pipe: WorkerPipe, markOutput: () => void) => Promise<T>,
    shared?: 'startup' | { valid(): boolean }) {
    const session = this.session.signal;
    let emitted = false;
    const attempt = async () => {
      session.throwIfAborted();
      signal.throwIfAborted();
      // A restarted worker cannot recognize just the tail of a previous stream.
      if (shared && shared !== 'startup' && !shared.valid()) throw new Error('Recognition stream closed');
      this.worker ??= this.open();
      const worker = this.worker;
      const timeout = AbortSignal.timeout(timeoutMs);
      // Drain shared probes and stream operations after a caller leaves. Only
      // shutdown or a stalled exchange should interrupt the shared pipe.
      const deadline = AbortSignal.any(shared ? [session, timeout] : [session, signal, timeout]);
      deadline.addEventListener('abort', worker.close, { once: true });
      try {
        if (worker.status === undefined) {
          const status = await this.initialize(worker);
          deadline.throwIfAborted();
          if (this.worker !== worker) throw new Error('Speech worker stopped');
          worker.status = status;
        }
        // A queued probe can finish normally unless inference got there
        // first. Release those joins before waiting for the audio.
        if (shared !== 'startup') for (const ready of this.waiting) ready();
        const result = await exchange(worker, () => {
          // A closed worker may still have replies buffered by readline.
          deadline.throwIfAborted();
          emitted = true;
        });
        deadline.throwIfAborted();
        return result;
      } catch (error) {
        // A broken pipe or interrupted utterance does not invalidate queued calls.
        if (this.worker === worker) {
          this.worker = undefined;
          worker.close();
        }
        deadline.throwIfAborted();
        throw error;
      } finally {
        deadline.removeEventListener('abort', worker.close);
      }
    };
    const next = this.tail.then(async () => {
      try {
        return await attempt();
      } catch (error) {
        // Keep the retry in this queue position. Interrupts and shutdown must
        // never start a replacement process or change the selected device.
        if (session.aborted || signal.aborted || !this.switchToFallback()) throw error;
        // Switch devices for subsequent calls, but never replay streamed audio.
        if (emitted) throw error;
        return attempt();
      }
    });
    this.tail = next.then(() => {}, () => {});
    return next;
  }

  close() {
    // A full shutdown also cancels requests still waiting to open the pipe.
    this.session.abort();
    this.session = new AbortController();
    this.worker?.close();
    this.worker = undefined;
  }
}
