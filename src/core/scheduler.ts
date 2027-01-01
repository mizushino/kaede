import * as cron from 'node-cron';
import fs from 'node:fs';
import { readText } from './customization.js';
import { logger } from './logger.js';
import { ScheduleStore, type ScheduleEntry } from './schedule_store.js';
import { storageRoot } from './workspace_paths.js';

export type { ScheduleEntry } from './schedule_store.js';
type ScheduleFireCallback = (entry: ScheduleEntry) => Promise<void>;
const maxPromptBytes = 64 * 1024;

function resolvePrompt(workspace: string, prompt: string) {
  if (typeof prompt !== 'string') throw new Error('Invalid schedule prompt');
  // Validate one entry at registration and at firing. Older oversized entries
  // must still be removable without suspending every task in the file.
  if (!prompt.startsWith('@template:')) {
    if (Buffer.byteLength(prompt, 'utf8') > maxPromptBytes) throw new Error('Schedule prompt exceeds 64 KiB');
    return prompt;
  }
  const name = /^@template:([\p{L}\p{N}_-]{1,64})$/u.exec(prompt)?.[1];
  if (!name) throw new Error('Expected @template:<name>');
  try {
    const text = readText(storageRoot(workspace), 'prompts/schedules/' + name + '.md', maxPromptBytes);
    if (!text) throw new Error();
    return text;
  } catch {
    throw new Error('Schedule template is missing or invalid');
  }
}

export class Scheduler {
  private readonly store: ScheduleStore;
  private readonly tasks = new Map<string, { expression: string; task: cron.ScheduledTask }>();
  private watching = false;

  constructor(
    filePath: string,
    private readonly callback: ScheduleFireCallback | undefined,
    private readonly timezone = 'Asia/Tokyo',
    private readonly workspace = process.env.WORKSPACE_DIR || 'workspace',
  ) {
    this.store = new ScheduleStore(filePath);
  }

  /** Standalone MCP edits the same data but must never start another set of timers. */
  static forManagement(filePath: string, workspaceDir?: string) {
    return new Scheduler(filePath, undefined, undefined, workspaceDir);
  }

  restore() {
    if (!this.callback) return;
    if (!this.watching) {
      fs.watchFile(this.store.file, { interval: 1000 }, this.reload);
      this.watching = true;
    }
    this.reload();
  }

  add(entry: Parameters<ScheduleStore['add']>[0]): ScheduleEntry {
    resolvePrompt(this.workspace, entry.prompt);
    const saved = this.store.add(entry);
    this.reload();
    return saved;
  }

  remove(id: string): boolean {
    const removed = this.store.remove(id);
    this.reload();
    return removed;
  }

  list(): ScheduleEntry[] {
    return this.store.read();
  }

  private readonly reload = () => {
    const callback = this.callback;
    if (!callback) return;
    let active: Map<string, ScheduleEntry>;
    try {
      active = new Map(this.store.read().filter(e => e.enabled).map(e => [e.id, e]));
    } catch {
      this.stop();
      logger.error('[Scheduler] Invalid schedule file. Tasks suspended until repaired.');
      return;
    }
    for (const [id, { expression, task }] of this.tasks) {
      if (active.get(id)?.cron === expression) continue;
      void task.destroy();
      this.tasks.delete(id);
    }
    for (const { id, cron: expression } of active.values()) {
      if (this.tasks.has(id)) continue;
      try {
        const task = cron.schedule(expression, async () => {
          try {
            // A different process can update the recipient or delete the task
            // between file watcher ticks. Resolve both entry and template now.
            const current = this.store.read().find(item => item.id === id);
            if (!current?.enabled || current.cron !== expression) return;
            const prompt = resolvePrompt(this.workspace, current.prompt);
            await callback({ ...current, prompt });
          } catch {
            logger.error('[Scheduler] Scheduled task failed. Check the entry and template.');
          }
        }, { timezone: this.timezone });
        this.tasks.set(id, { expression, task });
      } catch {
        logger.error('[Scheduler] Could not start scheduled task.');
      }
    }
  };

  stop() {
    for (const { task } of this.tasks.values()) void task.destroy();
    this.tasks.clear();
  }

  dispose() {
    if (this.watching) {
      fs.unwatchFile(this.store.file, this.reload);
      this.watching = false;
    }
    this.stop();
  }
}
