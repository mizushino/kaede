import { botPaths } from '../core/config.js';
import { GrowthPaused, StopGuard } from './stop.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { storageRoot } from '../core/workspace_paths.js';

export class BudgetExceeded extends Error {}
export class PermanentFailure extends Error {}

export function limit(value: string | undefined, fallback: number, max = 1_000_000_000) {
  if (!value?.trim()) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0 || n > max) throw new Error('Invalid growth budget');
  return n;
}

function decimal(text: string | undefined) {
  if (!text?.trim()) return;
  if (!/^\d+(\.\d{1,6})?$/.test(text.trim()) || Number(text) > 1_000_000) throw new Error('Invalid Growth pricing');
  return Number(text);
}

export function pricing(env: NodeJS.ProcessEnv) {
  const input = decimal(env.GROWTH_INPUT_USD_PER_MILLION);
  const output = decimal(env.GROWTH_OUTPUT_USD_PER_MILLION);
  const max = decimal(env.GROWTH_MAX_COST_USD);
  if ((input == null) !== (output == null) || (max !== undefined && (!input || !output))) {
    throw new Error('Configure both Growth token prices');
  }
  return { input, output, max };
}

type Usage = 'calls' | 'bytes' | 'experiments' | 'commits' | 'tokens' | 'micros' | 'input' | 'output' | 'estimated' | 'metered';
const active = new AsyncLocalStorage<Control>();

export function databasePath(env: NodeJS.ProcessEnv) {
  return storageRoot(path.join(botPaths(env).config, 'growth-control', 'local.sqlite'), true);
}

export class Control {
  readonly db: DatabaseSync;
  readonly deadline: number;
  readonly limits: Record<Usage, number>;
  readonly retries: number;
  readonly zone: string;
  guard?: StopGuard;

  constructor(env: NodeJS.ProcessEnv) {
    this.deadline = performance.now() + limit(env.GROWTH_MAX_RUNTIME_MINUTES, 30, 1440) * 60_000;
    this.retries = limit(env.GROWTH_MAX_RETRIES, 2, 5);
    this.zone = env.GROWTH_TIMEZONE?.trim() || 'Asia/Tokyo';
    this.limits = {
      tokens: limit(env.GROWTH_MAX_TOKENS, Number.MAX_SAFE_INTEGER),
      micros: Math.round((pricing(env).max ?? 1_000_000_000) * 1_000_000),
      input: Number.MAX_SAFE_INTEGER, output: Number.MAX_SAFE_INTEGER, estimated: Number.MAX_SAFE_INTEGER, metered: Number.MAX_SAFE_INTEGER,
      calls: limit(env.GROWTH_MAX_AI_CALLS, 50),
      bytes: limit(env.GROWTH_MAX_INPUT_BYTES, 2_000_000),
      experiments: limit(env.GROWTH_MAX_EXPERIMENTS, 6),
      commits: limit(env.GROWTH_MAX_COMMITS_PER_DAY, 3),
    };
    const dir = path.dirname(databasePath(env));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(dir, 'local.sqlite'), { timeout: 2000 });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS usage(day TEXT, kind TEXT, n INTEGER, PRIMARY KEY(day,kind));
      CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS attempts(id INTEGER PRIMARY KEY, time INTEGER, base TEXT, fingerprint TEXT, task TEXT, outcome TEXT, ms INTEGER);
      CREATE TABLE IF NOT EXISTS changes(sha TEXT PRIMARY KEY, parent TEXT, fingerprint TEXT, task TEXT);
      CREATE TABLE IF NOT EXISTS reverted(fingerprint TEXT PRIMARY KEY) WITHOUT ROWID;
      INSERT OR IGNORE INTO reverted SELECT fingerprint FROM attempts WHERE outcome='reverted' AND fingerprint<>'';
      CREATE TRIGGER IF NOT EXISTS remember_reverted AFTER INSERT ON attempts
        WHEN NEW.outcome='reverted' AND NEW.fingerprint<>''
        BEGIN INSERT OR IGNORE INTO reverted VALUES (NEW.fingerprint); END;
      DELETE FROM state WHERE key LIKE 'action/%' AND substr(key,8) NOT IN (SELECT fingerprint FROM attempts)
        AND substr(key,8) NOT IN (SELECT fingerprint FROM changes);
    `);
  }

  get(key: string) {
    return this.db.prepare('SELECT value FROM state WHERE key=?').get(key)?.value as string | undefined;
  }

  set(key: string, value: string) {
    this.db.prepare('INSERT OR REPLACE INTO state VALUES (?,?)').run(key, value);
  }

  day() {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: this.zone }).format(new Date());
  }

  available(kind: Usage) {
    const row = this.db.prepare('SELECT n FROM usage WHERE day=? AND kind=?').get(this.day(), kind);
    return Math.max(0, this.limits[kind] - Number(row?.n ?? 0));
  }

  // Charge before starting work, including retries. A concurrent CLI and
  // a scheduled run share the same bot-local daily allowance.
  charge(cost: Partial<Record<Usage, number>>) {
    this.remaining();
    const day = this.day();
    if (this.get('recoveredDay') === day) throw new BudgetExceeded('recovery');
    this.adjust(day, cost, true);
    return day;
  }

  adjust(day: string, cost: Partial<Record<Usage, number>>, reserve = false) {
    let over: Usage | undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const add = this.db.prepare('INSERT INTO usage VALUES (?,?,?) ON CONFLICT(day,kind) DO UPDATE SET n=n+excluded.n RETURNING n');
      for (const kind of Object.keys(cost) as Usage[]) {
        const amount = cost[kind]!;
        if (Number(add.get(day, kind, amount)!.n) > this.limits[kind]) {
          if (reserve) throw new BudgetExceeded(kind);
          over = kind;
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (over) throw new BudgetExceeded(over);
  }

  remaining() {
    this.guard?.check();
    const ms = Math.floor(this.deadline - performance.now());
    if (ms <= 0) throw new BudgetExceeded('runtime');
    return ms;
  }
}

export function control() { return active.getStore(); }
export function timeout(max: number) { return Math.min(control()?.remaining() ?? max, max); }

export async function withControl<T>(env: NodeJS.ProcessEnv, fn: (run: Control) => Promise<T>) {
  const existing = control();
  if (existing) return fn(existing);
  const guard = new StopGuard(env);
  try {
    const run = new Control(env);
    run.guard = guard;
    try {
      run.remaining();
      return await active.run(run, () => fn(run));
    } finally {
      run.db.close();
    }
  } finally {
    guard.close();
  }
}

export async function retry<T>(fn: () => Promise<T>) {
  const retries = control()?.retries ?? 0;
  for (let attempt = 0; ; attempt++) {
    timeout(1);
    try {
      return await fn();
    } catch (error) {
      if (attempt >= retries || error instanceof BudgetExceeded || error instanceof PermanentFailure || error instanceof GrowthPaused) throw error;
      await delay(timeout(250 * 2 ** attempt), undefined, { signal: control()?.guard?.signal });
    }
  }
}

// Some SDK startup calls have no cancellation argument. Their eventual
// response must never be applied after the session deadline.
export async function bounded<T>(fn: () => Promise<T>) {
  const ms = timeout(90_000);
  const signal = operationSignal(ms);
  let cancel: () => void;
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    const result = await Promise.race([fn(), stopped]);
    control()?.remaining();
    return result;
  } finally {
    signal.removeEventListener('abort', cancel!);
  }
}

export function operationSignal(max: number) {
  const signal = control()?.guard?.signal;
  const deadline = AbortSignal.timeout(timeout(max));
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}
