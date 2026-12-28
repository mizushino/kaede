import { botPaths } from '../core/config.js';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { storageRoot } from '../core/workspace_paths.js';

// Keep the emergency switch independent of the database, budget and scheduler.
// Every transition invalidates outstanding work, even a quick pause/resume.
export class GrowthPaused extends Error {
  constructor() { super('GROWTHの自動処理は停止中です。'); }
}

function file(env: NodeJS.ProcessEnv) {
  return storageRoot(path.join(botPaths(env).config,
    'growth-control', 'switch'), true);
}

function version(name: string) {
  try {
    const value = readFileSync(name, 'utf8');
    return /^running [a-f0-9-]{36}$/.test(value) ? value : 'paused';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'initial';
    throw error;
  }
}

const running = new Set<StopGuard>();

export function isPaused(env: NodeJS.ProcessEnv) {
  return version(file(env)) === 'paused';
}

export function setPaused(env: NodeJS.ProcessEnv, paused: boolean) {
  const name = file(env);
  if (!paused && version(name) !== 'paused') return;
  mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
  const temp = name + '.' + randomUUID();
  writeFileSync(temp, paused ? 'paused' : 'running ' + randomUUID(), { flag: 'wx', mode: 0o600 });
  renameSync(temp, name);
  for (const job of running) if (job.name === name) job.stop();
}

export class StopGuard {
  readonly name: string;
  private readonly epoch: string;
  private readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  private readonly interval: NodeJS.Timeout;

  constructor(env: NodeJS.ProcessEnv) {
    this.name = file(env);
    this.epoch = version(this.name);
    if (this.epoch === 'paused') throw new GrowthPaused();
    running.add(this);
    this.interval = setInterval(() => {
      try { this.check(); } catch { this.stop(); }
    }, 250).unref();
  }

  check() {
    if (this.signal.aborted || version(this.name) !== this.epoch) {
      this.stop();
      throw new GrowthPaused();
    }
  }

  stop() { this.controller.abort(new GrowthPaused()); }

  close() {
    clearInterval(this.interval);
    running.delete(this);
  }
}
