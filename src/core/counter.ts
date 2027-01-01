import fs from 'node:fs';
import { z } from 'zod';
import { logger } from './logger.js';
import { readState, writeState } from './state_file.js';

const timestamp = z.string().refine(text => Number.isFinite(Date.parse(text)));
const requestLog = z.object({
  startedAt: timestamp,
  lastUpdated: timestamp.optional(),
  model: z.string(),
  recv: z.int().nonnegative(),
  sent: z.int().nonnegative(),
}).transform(entry => ({ ...entry, lastUpdated: entry.lastUpdated ?? entry.startedAt }));
const persisted = z.object({ logs: z.array(requestLog) });
export type RequestLogEntry = z.infer<typeof requestLog>;
export interface RequestMeter {
  readonly sent: number;
  sentMessages(count?: number): void;
  trackDelivery?(finished: Promise<void>): void;
}

const LOG_RETENTION_DAYS = 90;
const jstDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' });

export class RequestCounter {
  private logs: RequestLogEntry[] = [];
  private readonly deliveries = new Set<Promise<void>>();
  private storageError?: 'read' | 'write';
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly dir: string) {
    try {
      const data = readState(dir, 'requests.json');
      if (data !== undefined) this.logs = persisted.parse(data).logs;
    } catch {
      // A new empty array must never replace unreadable history, even on shutdown.
      this.storageError = 'read';
      logger.error('[COUNTER] requests.json を読み込めないため、統計の保存を停止しました。');
    }
  }

  get storageIssue() { return this.storageError; }

  private scheduleSave(): void {
    if (this.storageError === 'read' || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveSync();
    }, 1000);
  }

  private saveSync(): void {
    if (this.storageError === 'read') return;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeState(this.dir, 'requests.json', { logs: this.logs });
      this.storageError = undefined;
    } catch {
      this.storageError = 'write';
      logger.error('[COUNTER] requests.json の保存に失敗しました。');
    }
  }

  /** Each attempt owns its log, even while another channel is sending. */
  startRequest(model: string, receivedCount: number): RequestMeter {
    const now = new Date().toISOString();
    const entry = { startedAt: now, lastUpdated: now, model, recv: receivedCount, sent: 0 };
    this.pruneOldLogs();
    this.logs.push(entry);
    this.scheduleSave();
    return {
      get sent() { return entry.sent; },
      trackDelivery: finished => {
        this.deliveries.add(finished);
        void finished.then(() => this.deliveries.delete(finished));
      },
      sentMessages: (count = 1) => {
        entry.sent += count;
        entry.lastUpdated = new Date().toISOString();
        this.scheduleSave();
      },
    };
  }

  getLogs(): RequestLogEntry[] {
    return [...this.logs];
  }

  /** Last N calendar dates in Japan, including today. Omit dates with no traffic. */
  getDailyStats(days: number = 7): { date: string; requests: number; recv: number; sent: number; models: Record<string, number> }[] {
    const buckets = new Map<string, { requests: number; recv: number; sent: number; models: Record<string, number> }>();
    const now = Date.now();
    const first = jstDay.format(now - (days - 1) * 86_400_000);

    for (const log of this.logs) {
      const time = Date.parse(log.startedAt);
      if (!Number.isFinite(time) || time > now) continue;
      const date = jstDay.format(time);
      if (date < first) continue;
      const b = buckets.get(date) ?? { requests: 0, recv: 0, sent: 0, models: Object.create(null) };
      b.requests++;
      b.recv += log.recv;
      b.sent += log.sent;
      b.models[log.model] = (b.models[log.model] || 0) + 1;
      buckets.set(date, b);
    }

    return Array.from(buckets.entries())
      .map(([date, stats]) => ({ date, ...stats }))
      .sort((a, b) => b.date.localeCompare(a.date));
  }

  /** Get total counts by model */
  getModelTotals(): Record<string, number> {
    const totals: Record<string, number> = Object.create(null);
    for (const log of this.getLogs()) {
      totals[log.model] = (totals[log.model] || 0) + 1;
    }
    return totals;
  }

  private pruneOldLogs(): void {
    const cutoff = new Date(Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    this.logs = this.logs.filter(log => log.startedAt >= cutoff);
  }

  // The provider can be gone while Discord still owes us a receipt. Wait
  // once per bot, after closing admission, with one deadline for all sessions.
  async flushAfterDeliveries(timeoutMs: number) {
    if (this.deliveries.size) {
      const timeout = Promise.withResolvers<void>();
      const timer = setTimeout(timeout.resolve, timeoutMs);
      try {
        await Promise.race([Promise.all(this.deliveries), timeout.promise]);
        if (this.deliveries.size) logger.warn('[COUNTER] Timed out waiting for Discord receipts');
      } finally { clearTimeout(timer); }
    }
    this.flush();
  }

  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.saveSync();
  }
}
