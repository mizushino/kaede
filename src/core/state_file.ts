import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { workspacePath } from './workspace_paths.js';

// Only absence means "no saved state". Callers validate the JSON and decide
// how to operate when the original cannot be read.
export function readState(dir: string, name: string): unknown {
  const file = workspacePath(dir, name);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// Single-writer bot state. A failed replacement leaves the last good file intact.
export function writeState(dir: string, name: string, data: unknown) {
  const file = workspacePath(dir, name);
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}
