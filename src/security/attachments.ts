import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { botPaths } from '../core/config.js';
import { workspacePath } from '../core/workspace_paths.js';

/** Attachment requests are supplied by the model, even when Discord runs in a privileged parent. */
export async function attachmentBytes(file: string, env = process.env) {
  const { workspace, temp } = botPaths(env);
  const name = path.resolve(workspace, file);
  const target = name.startsWith(temp + path.sep)
    ? workspacePath(temp, name) : workspacePath(workspace, name);
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024) throw new Error('Invalid attachment');
    return await handle.readFile();
  } finally { await handle.close(); }
}
