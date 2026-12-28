import * as cron from 'node-cron';
import { logger } from './logger.js';

export interface DreamConfig {
  enabled: boolean;
  cron: string;
  channelId: string;
  timezone: string;
  objectives: string;
}

export type DreamRunCallback = (prompt: string) => Promise<void>;

/**
 * Runs Kaede's autonomous maintenance turn on a separate schedule and session.
 * It deliberately has no interactive approval step: provider permissions remain
 * controlled by the normal environment configuration.
 */
export class DreamRunner {
  private task: cron.ScheduledTask | null = null;
  private running = false;

  constructor(readonly config: DreamConfig, private readonly runCallback: DreamRunCallback) {}

  start(): void {
    if (!this.config.enabled) {
      logger.log('[Dream] Disabled (set DREAM_ENABLED=1 to enable)');
      return;
    }
    if (!this.config.channelId) {
      logger.error('[Dream] DREAM_ENABLED is set but DREAM_CHANNEL_ID is empty; not starting');
      return;
    }
    if (!cron.validate(this.config.cron)) {
      logger.error(`[Dream] Invalid DREAM_CRON: ${this.config.cron}`);
      return;
    }
    this.task = cron.schedule(this.config.cron, () => void this.run(), { timezone: this.config.timezone });
    logger.log(`[Dream] Scheduled: ${this.config.cron} (${this.config.timezone}) → ch:${this.config.channelId}`);
  }

  stop(): void {
    this.task?.stop();
    this.task = null;
  }

  private async run(): Promise<void> {
    if (this.running) {
      logger.log('[Dream] Previous cycle is still running; skipping this cycle');
      return;
    }
    this.running = true;
    const startedAt = new Date().toISOString();
    logger.log(`[Dream] Starting autonomous cycle at ${startedAt}`);
    try {
      await this.runCallback(this.buildPrompt(startedAt));
      logger.log('[Dream] Autonomous cycle completed');
    } catch (err) {
      logger.error('[Dream] Autonomous cycle failed:', err);
    } finally {
      this.running = false;
    }
  }

  private buildPrompt(startedAt: string): string {
    return `You are in Kaede's autonomous nightly Dream Cycle, started at ${startedAt}.
No user is available and you must not ask for approval or clarification. Work independently.

Mission:
1. Inspect the workspace, existing functions, recent errors/logs if available, and unresolved project needs.
2. Consolidate durable knowledge into ${'`memory/`'} and write a concise run report in ${'`dreams/`'} (create directories if needed).
3. Find one or more concrete, valuable improvements. Implement bug fixes or small new capabilities directly when justified.
4. Run the relevant type-checks/tests after every code change; repair failures you introduce.
5. Do not delete user data, rotate credentials, publish externally, or make irreversible infrastructure changes.
6. Finish by sending a concise Japanese report: discoveries, changes, verification, and remaining risks.

Autonomous objectives configured by the owner:
${this.config.objectives || 'Improve reliability, retained knowledge, and useful capabilities based on evidence.'}`;
  }
}

export function loadDreamConfig(): DreamConfig {
  const enabled = ['1', 'true', 'yes', 'on', 'enabled'].includes((process.env.DREAM_ENABLED ?? '').trim().toLowerCase());
  return {
    enabled,
    cron: process.env.DREAM_CRON?.trim() || '0 3 * * *',
    channelId: process.env.DREAM_CHANNEL_ID?.trim() || '',
    timezone: process.env.DREAM_TIMEZONE?.trim() || 'Asia/Tokyo',
    objectives: process.env.DREAM_OBJECTIVES?.trim() || '',
  };
}
