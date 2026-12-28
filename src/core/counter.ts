import fs from 'fs';
import path from 'path';
import { logger } from './logger.js';

/** Per-request log entry */
export interface RequestLogEntry {
  startedAt: string;
  lastUpdated: string;
  model: string;
  recv: number;
  sent: number;
}

interface PersistedData {
  logs: RequestLogEntry[];
}

const LOG_RETENTION_DAYS = 90;
const jstDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' });

export class RequestCounter {
  private logs: RequestLogEntry[];
  private filePath: string;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(dir: string) {
    this.filePath = path.join(dir, 'requests.json');
    this.logs = this.load();
  }

  private load(): RequestLogEntry[] {
    try {
      if (fs.existsSync(this.filePath)) {
        const data = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
        // Support both old and new format
        if (Array.isArray(data.logs)) return data.logs;
        if (Array.isArray(data)) return data;
      }
    } catch (err) {
      logger.error('[COUNTER] Failed to load counts:', err);
    }
    return [];
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveSync();
    }, 1000);
  }

  private saveSync(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const data: PersistedData = { logs: this.logs };
      fs.writeFileSync(this.filePath, JSON.stringify(data, null, 2));
    } catch (err) {
      logger.error('[COUNTER] Failed to save counts:', err);
    }
  }

  /** Each attempt owns its log, even while another channel is sending. */
  startRequest(model: string, receivedCount: number) {
    const now = new Date().toISOString();
    const entry = { startedAt: now, lastUpdated: now, model, recv: receivedCount, sent: 0 };
    this.pruneOldLogs();
    this.logs.push(entry);
    this.scheduleSave();
    return {
      get sent() { return entry.sent; },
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

  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.saveSync();
  }
}
