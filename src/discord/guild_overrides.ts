import { z } from 'zod';
import { botPaths } from '../core/config.js';
import { logger } from '../core/logger.js';
import { readState, writeState } from '../core/state_file.js';

const guild = z.string().regex(/^\d{1,20}$/);

// Keep Discord overrides separate from the bot's CLI-managed policy and credentials.
export class GuildOverrides<T> {
  private readonly configDir = botPaths(process.env).config;
  private overrides?: Record<string, T>;

  constructor(private readonly name: string, private readonly value: z.ZodType<T>) {
    try {
      const saved = readState(this.configDir, name);
      this.overrides = saved === undefined ? {} : z.record(guild, value).parse(saved);
    } catch {
      logger.warn(`[Discord] ${name} を読み込めないため、設定の上書きを停止しました。`);
    }
  }

  get(guildId: string, onReadError?: T) {
    return this.overrides ? this.overrides[guildId] : onReadError;
  }

  set(guildId: string, value: T | undefined) {
    if (!this.overrides) throw new Error('Cannot overwrite unreadable guild settings');
    guild.parse(guildId);
    const next = { ...this.overrides };
    if (value !== undefined) next[guildId] = this.value.parse(value);
    else delete next[guildId];
    writeState(this.configDir, this.name, next);
    this.overrides = next;
  }
}
