import type { VoiceDraft } from '../core/messages.js';
import { resolveEffort } from '../core/reasoning.js';
import { logger } from '../core/logger.js';
import { codexAuthOptions } from './codex.js';
import { CodexAppServer } from './codex_app_server.js';
import { withInferenceWorkspace } from './inference.js';

const instruction = [
  'Prepare a brief possible spoken answer in the speaker’s language. This is unfinished speech.',
  'Each addition continues the same utterance and may correct it. Return only the revised draft.',
  'No tools, actions, searches or follow-up questions. Never claim an action was performed.',
  'If context, verification or action is needed, or no reply is appropriate, return only "-".',
].join(' ');

// Keep tentative speech out of the shared chat thread and its tool bridge.
// One disposable thread receives additions while the microphone stays open.
export class CodexVoiceDraft implements VoiceDraft {
  private readonly stop = new AbortController();
  private readonly signal: AbortSignal;
  private prefix = '';
  private sent = '';
  private draft?: string;
  private wake?: () => void;
  private steer?: () => void;

  constructor(lifetime: AbortSignal, private readonly model: string, private readonly effort: string,
    private readonly current: () => boolean) {
    this.signal = AbortSignal.any([lifetime, this.stop.signal]);
  }

  update(prefix: string) {
    if (this.signal.aborted || prefix === this.prefix) return;
    // Do not append an ASR revision to a different version of this sentence.
    if (!this.current() || !prefix.startsWith(this.prefix)) return this.cancel();
    const first = !this.prefix;
    this.prefix = prefix;
    this.draft = undefined;
    if (first) {
      void withInferenceWorkspace(process.env, (env, cwd) => this.run(env, cwd)).catch(() => {
        if (!this.signal.aborted) logger.warn('[Voice] 返事の下書きを中止し、発話確定後に処理します。');
        this.cancel();
      });
    } else {
      this.wake?.();
      this.steer?.();
    }
  }

  finish(transcript: string) {
    // Never stall the final turn on an unfinished draft.
    const usable = !this.signal.aborted && this.current() && transcript.startsWith(this.prefix);
    const text = usable ? this.draft : undefined;
    this.cancel();
    return text;
  }

  cancel() {
    this.stop.abort();
    this.draft = undefined;
  }

  private addition() {
    return JSON.stringify({ continuation: this.prefix.slice(this.sent.length) });
  }

  private async run(env: Record<string, string>, cwd: string) {
    const { signal } = this;
    signal.throwIfAborted();
    const server = new CodexAppServer({ env, ...codexAuthOptions(env, cwd) }, cwd, true);
    const close = () => {
      this.wake?.();
      server.close();
    };
    signal.addEventListener('abort', close, { once: true });
    try {
      if (!await server.supportsActiveAccount()) return;
      const options = {
        workingDirectory: cwd, model: this.model || undefined, modelReasoningEffort: resolveEffort('codex', this.effort),
        sandboxMode: 'read-only', approvalPolicy: 'never', networkAccessEnabled: false, webSearchMode: 'disabled',
      } as const;
      let thread: string | null = null;
      while (!signal.aborted) {
        if (this.sent === this.prefix) {
          await new Promise<void>(resolve => { this.wake = resolve; });
          this.wake = undefined;
          continue;
        }
        const prompt: string = thread ? this.addition() : instruction + '\n' + JSON.stringify({ speech: this.prefix });
        this.sent = this.prefix;
        let response = '';
        let pending: Promise<void> | undefined;
        const append = () => {
          if (pending || signal.aborted || this.sent === this.prefix) return;
          const prefix = this.prefix;
          response = '';
          // The events loop must keep reading to dispatch the steering receipt.
          pending = server.steer(this.addition()).then(accepted => {
            pending = undefined;
            if (!accepted) return; // The next turn of this temporary thread owns it.
            this.sent = prefix;
            this.steer?.();
          }).catch(() => this.cancel());
        };
        for await (const event of server.events(prompt, thread, options, undefined, true)) {
          if (event.type === 'thread.started') thread = event.thread_id;
          if (event.type === 'turn.started') {
            this.steer = append;
            append();
          }
          if (event.type === 'item.completed' && event.item.type === 'agent_message') response = event.item.text.trim();
        }
        this.steer = undefined;
        await pending;
        if (!signal.aborted && this.sent === this.prefix && response && response !== '-') {
          this.draft = response.slice(0, 600);
        }
      }
    } finally {
      signal.removeEventListener('abort', close);
      server.close();
    }
  }
}
