import { providerLaunch } from '../security/provider.js';
import type { CopilotClient } from '@github/copilot-sdk';
import { loadOptionalSdk } from './optional_sdk.js';
import { logger } from './logger.js';

type CopilotSdkModule = typeof import('@github/copilot-sdk');

export class CopilotClientManager {
  constructor(private readonly env = process.env, private readonly growthDir?: string) {}

  private client: CopilotClient | null = null;
  private clientPromise: Promise<CopilotClient> | null = null;
  private _generation = 0;
  private shuttingDown = false;

  get generation(): number {
    return this._generation;
  }

  async getClient(): Promise<CopilotClient> {
    if (this.shuttingDown) {
      throw new Error('CopilotClientManager is shutting down');
    }
    if (!this.clientPromise) {
      const generation = this.generation;
      this.clientPromise = this.start(generation).catch(error => {
        // A failed startup belongs only to its own generation, even if a
        // replacement started while this one was still pending.
        this.invalidate(generation);
        throw error;
      });
    }
    return this.clientPromise;
  }

  private async start(generation: number): Promise<CopilotClient> {
    const sdk = await loadOptionalSdk<CopilotSdkModule>('@github/copilot-sdk');
    const opts: Record<string, unknown> = { logLevel: 'warning' };
    const env = this.env;
    if (env !== process.env) opts.env = env;
    const isByok = !!env.COPILOT_PROVIDER_BASE_URL;
    if (env.GITHUB_TOKEN) {
      opts.gitHubToken = env.GITHUB_TOKEN;
    } else if (!isByok) {
      opts.useLoggedInUser = true;
    }
    // Copilot CLI 1.0.36+ requires COPILOT_MODEL at CLI startup when BYOK is
    // active, even though we also pass `model` per session. Backfill from
    // AGENT_MODEL unconditionally so the CLI and spawned sub-agents
    // sees the model we configured.
    if (!env.COPILOT_MODEL && env.AGENT_MODEL) {
      env.COPILOT_MODEL = env.AGENT_MODEL;
    }
    const launch = providerLaunch('copilot', env.COPILOT_CLI_PATH, env, this.growthDir);
    if (launch) {
      opts.connection = sdk.RuntimeConnection.forStdio({ path: launch.command });
      opts.env = launch.env;
    }
    const client = new sdk.CopilotClient(opts);
    try {
      await client.start();
      if (this.shuttingDown) throw new Error('CopilotClientManager is shutting down');
      if (generation !== this.generation) throw new Error('Connection is closed');
    } catch (error) {
      void client.stop().catch(() => {});
      throw error;
    }
    this.client = client;
    if (isByok) {
      logger.log(`[CopilotClient] Started (BYOK: ${env.COPILOT_PROVIDER_TYPE})`);
    } else {
      logger.log('[CopilotClient] Started');
    }
    return client;
  }

  invalidate(generation = this.generation): void {
    if (generation !== this.generation) return;
    this._generation++;
    const oldClient = this.client;
    this.client = null;
    this.clientPromise = null;
    if (oldClient) oldClient.stop().catch(() => {});
  }

  async warmup(): Promise<void> {
    logger.log('[CopilotClient] Warming up...');
    try {
      await this.getClient();
    } catch (err) {
      logger.log('[CopilotClient] Warmup failed (will retry on first message):', (err as Error).message);
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const pending = this.clientPromise;
    this.clientPromise = null;

    let client: CopilotClient | null = null;
    if (pending) {
      client = await pending.catch(() => null);
    }
    // Check if a new client was created after we cleared clientPromise
    if (!client) {
      client = this.client;
      this.client = null;
    }
    if (!client) return;

    try {
      await Promise.race([
        client.stop(),
        new Promise(r => setTimeout(r, 3_000)),
      ]);
    } catch (err) {
      logger.error('[CopilotClient] Stop error:', err);
    }
  }
}
