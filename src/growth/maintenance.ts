import { botPaths } from '../core/config.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { storageRoot, workspacePath } from '../core/workspace_paths.js';
import { limit } from './control.js';

function usageFile(env: NodeJS.ProcessEnv, file: string) {
  const name = createHash('sha256').update(file).digest('hex');
  return storageRoot(path.join(botPaths(env).config, 'function-use', name), true);
}

// No arguments, results or identities are recorded.
export function usedFunction(full: string) {
  if (!/^(1|true|yes|on|enabled)$/i.test(process.env.GROWTH_ENABLED?.trim() ?? '')) return;
  try {
    const relative = path.relative(botPaths(process.env).workspace, full);
    const file = usageFile(process.env, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, '', { mode: 0o600 });
    return path.basename(file);
  } catch { /* telemetry must never block a function */ }
}

export const archiveDir = '.growth-archive/';
function staleBefore(env: NodeJS.ProcessEnv, now: number) {
  return now - limit(env.GROWTH_STALE_DAYS, 90, 3650) * 86_400_000;
}

// Calls before the file's most recent change do not establish use of the
// deployed version. Missing usage is only grounds for a manual review.
function functionActivity(env: NodeJS.ProcessEnv, dir: string, file: string, modified: number, stale: number) {
  if (!/\.[cm]?[jt]s$/i.test(file) ||
      path.dirname(path.join(dir, file)) !== path.resolve(env.FUNCTIONS_DIR || path.join(dir, 'functions'))) return;
  const used = fs.statSync(usageFile(env, file), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (Math.max(modified, used) < stale) return 'idle';
  return used >= modified ? 'used' : 'unseen';
}

export function deployedActivity(env: NodeJS.ProcessEnv, dir: string, files: string[], now: number) {
  const stale = staleBefore(env, now);
  for (const file of files) {
    if (file.startsWith('tests/') || file.startsWith(archiveDir)) continue;
    const modified = fs.statSync(workspacePath(dir, file), { throwIfNoEntry: false })?.mtimeMs;
    if (modified === undefined) return 'unseen';
    // An accepted proposal changes one workspace file, plus its tests.
    return functionActivity(env, dir, file, modified, stale);
  }
}

export function audit(env: NodeJS.ProcessEnv, dir: string, sources: Record<string,string>, now: number) {
  const stale = staleBefore(env, now);
  const seen = new Map<string, string>();
  const duplicates: [string, string][] = [], idle: string[] = [], review: string[] = [], archived: string[] = [];
  for (const [file, content] of Object.entries(sources)) {
    if (file.startsWith(archiveDir)) {
      archived.push(file.slice(archiveDir.length).replace(/\.archived$/, ''));
      continue;
    }
    const full = path.join(dir, file);
    const modified = fs.statSync(full, { throwIfNoEntry: false })?.mtimeMs ?? now;
    const activity = functionActivity(env, dir, file, modified, stale);
    if (activity) {
      const match = seen.get(content);
      if (match) duplicates.push([match, file]);
      else seen.set(content, file);
      if (activity === 'idle') idle.push(file);
    } else if (modified < stale && /\.md$|^(memory|knowledge|docs)\//i.test(file)) review.push(file);
  }
  return { duplicates, idle, review, archived };
}
