import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import { botPaths } from '../core/config.js';
import { logger } from '../core/logger.js';
import { workspacePath } from '../core/workspace_paths.js';

const guild = z.string().regex(/^\d{1,20}$/);

// Keep Discord overrides separate from the bot's CLI-managed policy and credentials.
export class GuildOverrides<T> {
  private readonly configDir = botPaths(process.env).config;
  private overrides?: Record<string, T>;

  constructor(private readonly name: string, private readonly value: z.ZodType<T>) {
    try {
      const file = workspacePath(this.configDir, name);
      const settings = z.record(guild, value);
      this.overrides = fs.existsSync(file) ? settings.parse(JSON.parse(fs.readFileSync(file, 'utf8'))) : {};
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
    const file = workspacePath(this.configDir, this.name);
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(temp, file);
      this.overrides = next;
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
}
