import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { botPaths } from '../core/config.js';
import { workspacePath } from '../core/workspace_paths.js';

// Codex and ACP keep only a reference to the provider's conversation.
// Missing, unreadable and malformed records must not be treated alike.
export function sessionFile(subdir: string, key: string) {
  return workspacePath(botPaths(process.env).temp, path.join(subdir, encodeURIComponent(key) + '.json'));
}

export async function readSessionFile(file: string, field: 'threadId' | 'sessionId') {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('Unable to read saved session');
  }
  try {
    const record = JSON.parse(raw);
    const id = record[field];
    if (typeof id === 'string' && id.trim()) {
      return {
        id, currentModel: typeof record.currentModel === 'string' ? record.currentModel : undefined,
        instructionsHash: typeof record.instructionsHash === 'string' ? record.instructionsHash : undefined,
      };
    }
  } catch { /* Never include the contents of an invalid state file in an error. */ }
  throw new Error('Invalid saved session');
}

export async function writeSessionFile(file: string, data: object) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const next = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(next, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true });
    await fs.rename(next, file);
  } catch (error) {
    await fs.unlink(next).catch(() => {});
    throw error;
  }
}

export async function removeSessionFile(file: string) {
  try {
    await fs.unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
