import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validate } from 'node-cron';
import { z } from 'zod';
import { acquireFileLock } from './file_lock.js';
import { storageRoot } from './workspace_paths.js';

const schedule = z.strictObject({
  id: z.string().min(1),
  cron: z.string().refine(validate),
  channelId: z.string().min(1),
  guildId: z.string().optional(),
  prompt: z.string().refine(text => text.trim().length > 0),
  description: z.string().optional(),
  enabled: z.boolean(),
});
export type ScheduleEntry = z.infer<typeof schedule>;
const schedules = z.array(schedule).refine(entries => new Set(entries.map(entry => entry.id)).size === entries.length);

/** Only the bot's private state holds recipients, cron expressions and inline prompts. */
export class ScheduleStore {
  readonly file: string;

  constructor(file: string) {
    this.file = storageRoot(file, true);
  }

  read(): ScheduleEntry[] {
    const file = storageRoot(this.file, true);
    try {
      return schedules.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      // Parse errors may contain private prompt text.
      throw new Error('Cannot read schedules. Check the schedule file before retrying.');
    }
  }

  /** Serialize bot and standalone MCP writers, always merging against the latest snapshot. */
  private update(edit: (items: ScheduleEntry[]) => boolean) {
    const target = storageRoot(this.file, true);
    const temp = target + '.' + randomUUID() + '.tmp';
    let release: () => void;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      release = acquireFileLock(target + '.lock');
    } catch {
      throw new Error('Schedule storage is busy or unavailable. Retry later or check the lock with doctor.');
    }
    try {
      const items = this.read();
      if (!edit(items)) return false;
      fs.writeFileSync(temp, JSON.stringify(items, null, 2), { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(temp, target);
      return true;
    } finally {
      try { fs.rmSync(temp, { force: true }); }
      finally { release(); }
    }
  }

  add(input: Omit<ScheduleEntry, 'id' | 'enabled'> & Partial<Pick<ScheduleEntry, 'id' | 'enabled'>>) {
    const result = schedule.safeParse({
      ...input, id: input.id ?? 'sched_' + randomUUID(), enabled: input.enabled ?? true,
    });
    if (!result.success) throw new Error('Invalid cron expression or schedule parameters');
    const entry = result.data;
    this.update(items => {
      if (items.some(item => item.id === entry.id)) throw new Error('A schedule with that ID already exists');
      items.push(entry);
      return true;
    });
    return entry;
  }

  remove(id: string) {
    return this.update(items => {
      const index = items.findIndex(item => item.id === id);
      if (index < 0) return false;
      items.splice(index, 1);
      return true;
    });
  }
}
