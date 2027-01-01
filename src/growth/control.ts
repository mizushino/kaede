import { growthLimit, growthTimezone } from '../core/growth_settings.js';
import { botPaths } from '../core/config.js';
import { GrowthPaused, StopGuard } from './stop.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { storageRoot } from '../core/workspace_paths.js';

export class BudgetExceeded extends Error {}
export class PermanentFailure extends Error {}
export class RecoveryRequired extends Error {
  constructor() {
    super('管理DBが空または見つかりません。growth pause の後に growth recover-db で復旧してください。');
  }
}

function decimal(text: string | undefined) {
  if (!text?.trim()) return;
  if (!/^\d+(\.\d{1,6})?$/.test(text.trim()) || Number(text) > 1_000_000) throw new Error('Invalid Growth pricing');
  return Number(text);
}

export function pricing(env: NodeJS.ProcessEnv) {
  const input = decimal(env.GROWTH_INPUT_USD_PER_MILLION);
  const output = decimal(env.GROWTH_OUTPUT_USD_PER_MILLION);
  if ((input == null) !== (output == null)) {
    throw new Error('Configure both Growth token prices');
  }
  return { input, output };
}

type Limited = 'experiments' | 'commits';
type Usage = Limited | 'calls' | 'micros' | 'input' | 'output' | 'estimated' | 'metered' | 'priced' | 'unpriced';
const active = new AsyncLocalStorage<Control>();

export function databasePath(env: NodeJS.ProcessEnv) {
  return storageRoot(path.join(botPaths(env).config, 'growth-control', 'local.sqlite'), true);
}

export class Control {
  readonly db: DatabaseSync;
  readonly deadline: number;
  readonly limits: Record<Limited, number>;
  readonly retries: number;
  readonly zone: string;
  guard?: StopGuard;

  constructor(env: NodeJS.ProcessEnv) {
    this.deadline = performance.now() + growthLimit(env, 'GROWTH_MAX_RUNTIME_MINUTES') * 60_000;
    this.retries = growthLimit(env, 'GROWTH_MAX_RETRIES');
    this.zone = growthTimezone(env);
    this.limits = {
      experiments: growthLimit(env, 'GROWTH_MAX_EXPERIMENTS'),
      commits: growthLimit(env, 'GROWTH_MAX_COMMITS_PER_DAY'),
    };
    const file = databasePath(env);
    // Opening an empty database would turn a recoverable loss into a fresh
    // installation, whose daily backup would replace the last good snapshot.
    if (!statSync(file, { throwIfNoEntry: false })?.size && existsSync(file + '.backup')) {
      throw new RecoveryRequired();
    }
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file, { timeout: 2000 });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS usage(day TEXT, kind TEXT, n INTEGER, PRIMARY KEY(day,kind));
      CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS attempts(id INTEGER PRIMARY KEY, time INTEGER, base TEXT, fingerprint TEXT, task TEXT, outcome TEXT, ms INTEGER);
      CREATE TABLE IF NOT EXISTS changes(sha TEXT PRIMARY KEY, parent TEXT, fingerprint TEXT, task TEXT);
      CREATE TABLE IF NOT EXISTS reverted(fingerprint TEXT PRIMARY KEY) WITHOUT ROWID;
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

  available(kind: Limited) {
    const row = this.db.prepare('SELECT n FROM usage WHERE day=? AND kind=?').get(this.day(), kind);
    return Math.max(0, this.limits[kind] - Number(row?.n ?? 0));
  }

  // The CLI and scheduler share daily experiment and commit limits.
  charge(cost: Partial<Record<Limited, number>>) {
    this.remaining();
    const day = this.day();
    if (this.get('recoveredDay') === day) throw new BudgetExceeded('recovery');
    this.adjust(day, cost);
    return day;
  }

  adjust(day: string, cost: Partial<Record<Usage, number>>) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const add = this.db.prepare('INSERT INTO usage VALUES (?,?,?) ON CONFLICT(day,kind) DO UPDATE SET n=n+excluded.n RETURNING n');
      for (const kind of Object.keys(cost) as Usage[]) {
        const amount = cost[kind]!;
        const total = Number(add.get(day, kind, amount)!.n);
        if ((kind === 'experiments' || kind === 'commits') && amount > 0 && total > this.limits[kind]) {
          throw new BudgetExceeded(kind);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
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

export async function retry<T>(fn: (attempt: number) => Promise<T>) {
  const retries = control()?.retries ?? 0;
  for (let attempt = 0; ; attempt++) {
    timeout(1);
    try {
      return await fn(attempt);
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
