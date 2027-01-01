import { constants } from 'node:fs';
import { lstat, open, readdir, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { botPaths } from '../core/config.js';
import { workspacePath } from '../core/workspace_paths.js';

const MAX_BYTES = 32 * 1024 * 1024;

/** Attachment requests are supplied by the model, even when Discord runs in a privileged parent. */
export async function attachmentBytes(file: string, env = process.env) {
  const { workspace, temp } = botPaths(env);
  const name = path.resolve(workspace, file);
  const target = name.startsWith(temp + path.sep)
    ? workspacePath(temp, name) : workspacePath(workspace, name);
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) throw new Error('Invalid attachment');
    return await handle.readFile();
  } finally { await handle.close(); }
}

type IncomingFile = { name: string; url: string; size: number; contentType: string | null };

// Only clean up files from this receiver, never provider state or workspace files.
export async function pruneAttachments(root: string, now = Date.now()) {
  for (const name of await readdir(root)) {
    if (!/^kaede-incoming-[0-9a-f-]{36}_/.test(name)) continue;
    const file = path.join(root, name);
    const stat = await lstat(file).catch(() => undefined);
    if (stat?.isFile() && now - stat.mtimeMs >= 24 * 60 * 60 * 1000) await unlink(file);
  }
}

export async function receiveAttachments(
  root: string, incoming: Iterable<IncomingFile>, images: string[], files: string[], lifetime: AbortSignal,
) {
  let remaining = MAX_BYTES;
  const saved: string[] = [];
  const cleanup = async () => { await Promise.all(saved.map(file => unlink(file))); };
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(30_000)]);
  try {
    for (const item of incoming) {
      signal.throwIfAborted();
      if (item.size > remaining) throw new Error('Attachment size limit exceeded');
      const file = workspacePath(root, 'kaede-incoming-' + randomUUID() + '_' + path.basename(item.name));
      const response = await fetch(item.url, { signal });
      if (!response.ok || !response.body) throw new Error('Attachment download failed');
      const handle = await open(file, 'wx', 0o600);
      saved.push(file);
      try {
        for await (const chunk of response.body) {
          signal.throwIfAborted();
          remaining -= chunk.byteLength;
          if (remaining < 0) throw new Error('Attachment size limit exceeded');
          await handle.writeFile(chunk);
        }
      } finally { await handle.close(); }
      (item.contentType?.startsWith('image/') ? images : files).push(file);
    }
    return cleanup;
  } catch {
    await cleanup();
    lifetime.throwIfAborted();
    throw new Error('添付ファイルを取得できませんでした。合計32 MiB以内で再送してください。');
  }
}
