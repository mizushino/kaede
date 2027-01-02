import type { Messenger } from '../core/messenger.js';
import type { RequestCounter } from '../core/counter.js';
import type { QueuedMessage } from '../core/messages.js';
import { codexPrompt } from '../core/prompt_helpers.js';
import type { Scheduler } from '../core/scheduler.js';
import { CodexCodeProvider, codexExtraConfig } from './codex.js';
import { usesCustomCodexEndpoint } from './codex_app_server.js';
import { CodexVoiceDraft } from './codex_voice_draft.js';
import type { ModelListing } from './base_agent.js';
import { McpAgent, type McpAgentConfig } from './mcp_agent.js';

export type { ReasoningEffort } from './mcp_agent.js';

const CODEX_CONFIG: McpAgentConfig = {
  providerName: 'codex',
  fatalAuthErrorMatch: 'authentication',
  createProvider: (args) => new CodexCodeProvider(args),
};

export class CodexAgent extends McpAgent {
  private readonly drafts = new AbortController();
  constructor(
    messenger: Messenger,
    workspaceDir: string,
    model: string,
    counter: RequestCounter,
    scheduler: Scheduler | undefined,
    sessionKey?: string,
    botUserId?: string,
  ) {
    super(CODEX_CONFIG, messenger, workspaceDir, model, counter, scheduler, sessionKey, botUserId);
  }

  async warmVoice(signal: AbortSignal): Promise<void> {
    if (!this.processingPromise && this.provider instanceof CodexCodeProvider) {
      await this.provider.warmVoice(signal, { model: this.model, reasoningEffort: this.reasoningEffort });
    }
  }

  protected override buildPrompt(items: QueuedMessage[]): string {
    return codexPrompt(items);
  }

  voiceDraft(signal: AbortSignal) {
    if (signal.aborted || this.drafts.signal.aborted ||
        usesCustomCodexEndpoint(process.env, codexExtraConfig(process.env, 'inference'))) return;
    const model = this.model, effort = this.reasoningEffort;
    return new CodexVoiceDraft(AbortSignal.any([signal, this.drafts.signal]), model, effort,
      () => this.model === model && this.reasoningEffort === effort);
  }

  override async dispose() {
    this.drafts.abort();
    await super.dispose();
  }

  override async deleteSession() {
    this.drafts.abort();
    await super.deleteSession();
  }

  static async listModels(): Promise<ModelListing> {
    const models = CodexCodeProvider.listModels();
    return {
      models: models.map(m => ({
        id: m.id,
        displayName: m.displayName,
        effort: m.effort,
        autocompleteLabel: `${m.id} — ${m.displayName}`,
      })),
      columns: [
        { key: 'id', header: 'MODEL' },
        { key: 'effort', header: 'EFFORT' },
      ],
      footnote: '_Codex SDK does not expose a model-list API; this is a static fallback. Override with `CODEX_MODELS=a,b,c`._',
    };
  }
}
