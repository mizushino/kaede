import { defaultGrowthCron, growthTimezone } from '../core/growth_settings.js';
import * as cron from 'node-cron';
import { GrowthPaused } from './stop.js';
import { logger } from '../core/logger.js';
import { growthEnabled } from '../core/config.js';

const enabled = (value?: string) => ['1', 'true', 'yes', 'on', 'enabled'].includes(value?.trim().toLowerCase() ?? '');

export function curiosityEnabled(env: NodeJS.ProcessEnv) {
  return enabled(env.GROWTH_CURIOSITY_ENABLED?.trim() || '1');
}

export function growthObjectives(env: NodeJS.ProcessEnv) {
  return env.GROWTH_OBJECTIVES?.trim() || '';
}

export function loadGrowthConfig(env: NodeJS.ProcessEnv = process.env) {
  const learning = growthEnabled(env);
  const schedule = env.GROWTH_CRON?.trim() || defaultGrowthCron;
  return {
    learning,
    source: learning && env.GROWTH_SOURCE_ENABLED === '1',
    cron: schedule.toLowerCase() === 'off' ? null : schedule,
    timezone: growthTimezone(env),
  };
}

export type GrowthConfig = ReturnType<typeof loadGrowthConfig>;

export class GrowthRunner {
  private task: cron.ScheduledTask | null = null;
  private running = false;

  constructor(readonly config: GrowthConfig, private readonly actions: {
    reflect: () => Promise<void>;
  }) {}

  start(): void {
    const { learning, cron: schedule, timezone } = this.config;
    if (this.task || !learning || !schedule) return;
    if (!cron.validate(schedule)) {
      logger.error('[Growth] Check GROWTH_CRON');
      return;
    }
    try {
      new Intl.DateTimeFormat('en', { timeZone: timezone });
      this.task = cron.schedule(schedule, () => this.run(), { timezone });
    } catch (error) {
      logger.error('[Growth] Cannot schedule cycle. Check GROWTH_TIMEZONE and GROWTH_CRON', error);
    }
  }

  stop(): void {
    this.task?.destroy();
    this.task = null;
  }

  async run(): Promise<void> {
    if (!this.config.learning) return;
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      await this.actions.reflect();
    } catch (err) {
      if (!(err instanceof GrowthPaused)) logger.error('[Growth] Cycle failed. Check /growth doctor.');
    } finally {
      this.running = false;
    }
  }
}
