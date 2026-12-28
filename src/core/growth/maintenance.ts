import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { storageRoot } from '../workspace_paths.js';
import { limit } from './control.js';

function usageFile(env: NodeJS.ProcessEnv, file: string) {
  const name = createHash('sha256').update(file).digest('hex');
  return storageRoot(path.join(env.CONFIG_DIR || path.join('.kaede', env.AGENT_NAME || 'agent'), 'function-use', name), true);
}

// No arguments, results or identities are recorded.
export function usedFunction(full: string) {
  if (!/^(1|true|yes|on|enabled)$/i.test(process.env.GROWTH_ENABLED?.trim() ?? '')) return;
  try {
    const relative = path.relative(path.resolve(process.env.WORKSPACE_DIR || 'workspace'), full);
    const file = usageFile(process.env, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, '', { mode: 0o600 });
  } catch { /* telemetry must never block a function */ }
}

export const archiveDir = '.growth-archive/';
export function audit(env: NodeJS.ProcessEnv, dir: string, sources: Record<string,string>, now: number) {
  const stale = now - limit(env.GROWTH_STALE_DAYS, 90, 3650) * 86_400_000;
  const seen = new Map<string, string>();
  const duplicates: [string, string][] = [], idle: string[] = [], review: string[] = [], archived: string[] = [];
  const functions = path.resolve(env.FUNCTIONS_DIR || path.join(dir, 'functions'));
  for (const [file, content] of Object.entries(sources)) {
    if (file.startsWith(archiveDir)) {
      archived.push(file.slice(archiveDir.length).replace(/\.archived$/, ''));
      continue;
    }
    const full = path.join(dir, file);
    const modified = fs.statSync(full, { throwIfNoEntry: false })?.mtimeMs ?? now;
    if (path.dirname(full) === functions && /\.[cm]?[jt]s$/i.test(file)) {
      const match = seen.get(content);
      if (match) duplicates.push([match, file]);
      else seen.set(content, file);
      const used = fs.statSync(usageFile(env, file), { throwIfNoEntry: false })?.mtimeMs;
      if (Math.max(modified, used ?? 0) < stale) idle.push(file);
    } else if (modified < stale && /\.md$|^(memory|knowledge|docs)\//i.test(file)) review.push(file);
  }
  return { duplicates, idle, review, archived };
}
