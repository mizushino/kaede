import type { Messenger } from '../core/messenger.js';
import type { RequestCounter } from '../core/counter.js';
import type { Scheduler } from '../core/scheduler.js';
import { AntigravityCodeProvider } from './antigravity.js';
import type { ModelListing } from './base_agent.js';
import { AcpAgent, type AcpAgentConfig } from './acp_agent.js';

export type { ReasoningEffort } from './mcp_agent.js';

const ANTIGRAVITY_CONFIG: AcpAgentConfig = {
  providerName: 'antigravity',
  fatalAuthErrorMatch: 'authentication',
  createProvider: (args) => new AntigravityCodeProvider(args),
};

export class AntigravityAgent extends AcpAgent {
  constructor(
    messenger: Messenger,
    workspaceDir: string,
    model: string,
    counter: RequestCounter,
    scheduler: Scheduler | undefined,
    sessionKey?: string,
    botUserId?: string,
  ) {
    super(ANTIGRAVITY_CONFIG, messenger, workspaceDir, model, counter, scheduler, sessionKey, botUserId);
  }

  static async listModels(): Promise<ModelListing> {
    const models = await AntigravityCodeProvider.listModels({ workspaceDir: process.env.WORKSPACE_DIR });
    return AcpAgent.buildModelListing(models);
  }
}
