import fs from 'node:fs/promises';
import path from 'node:path';
import { git } from './workspace.js';
import { validateGrowthEdit } from './materials.js';

const privatePart = /^(?:\.git|\.gitmodules|\.gitattributes|\.kaede|\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.netrc|node_modules|credentials(?:\..*)?|secrets?(?:\..*)?|id_rsa|id_ed25519|.*\.(?:log|pem|p12|key))$/i;
export const secrets = /-----BEGIN [\w ]*PRIVATE KEY|(?:gh[pousr]_|github_pat_)[\w-]{15,}|(?:password|token|api[_-]?key|secret)["']?\s*[:=]\s*["']?[\w.-]{8,}|<[@#][!&]?\d+>|[\w.+-]+@[\w.-]+\.\w+/i;

// Check the live path as well as Git tree modes. An untracked symlink, nested
// repository or locally created file must never become a new file proposal.
export async function validatePath(dir: string, file: string, creating = false) {
  const parts = file.split('/');
  if (/[\\:\x00-\x1f\x7f]/.test(file) || /^\.github\/workflows\//i.test(file) ||
      parts.some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || privatePart.test(p))) {
    throw new Error('Invalid workspace path');
  }
  let current = dir;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!stat) return;
    if (current === path.join(dir, file)) {
      if (creating || !stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe workspace file');
    } else if (!stat.isDirectory() || await fs.lstat(path.join(current, '.git')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    })) throw new Error('Unsafe workspace directory');
  }
}

export async function snapshot(dir: string, base: string) {
  const sources: Record<string, string> = Object.create(null);
  const modes = new Map<string, string>();
  let bytes = 0;
  const entries = (await git(dir, ['ls-tree', '-rlz', base])).split('\0').filter(Boolean);
  for (const entry of entries) {
    const match = /^(100644|100755) blob ([a-f0-9]+) +([0-9]+)\t(.+)$/u.exec(entry);
    if (!match) throw new Error('Expected regular workspace files');
    const [, mode, hash, size, file] = match;
    await validatePath(dir, file);
    modes.set(file, mode);
    if (Number(size) > 96_000 || bytes + Number(size) > 384_000) continue;
    const content = await git(dir, ['cat-file', 'blob', hash]);
    if (/[\x00\uFFFD]/.test(content) || secrets.test(content) || secrets.test(file)) continue;
    try { validateGrowthEdit(file, content); }
    catch { continue; } // Never forward an invalid workbook or vocabulary to the planner.
    sources[file] = content;
    bytes += Number(size);
  }
  return { base, sources, modes };
}

export type Snapshot = Awaited<ReturnType<typeof snapshot>>;

export async function writeFile(root: string, file: string, text: string) {
  const full = path.join(root, file);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, text);
  return full;
}

export async function buildTree(dir: string, base: string, modes: Map<string,string>, changes: Map<string,string>, remove?: string) {
  const tmp = await fs.mkdtemp(path.join(dir, '.git', 'growth-index-'));
  const index = path.join(tmp, 'index');
  try {
    await git(dir, ['read-tree', base], index);
    if (remove) await git(dir, ['update-index', '--force-remove', '--', remove], index);
    for (const [name, text] of changes) {
      const blob = await writeFile(tmp, 'blob', text);
      const hash = (await git(dir, ['hash-object', '-w', '--no-filters', '--', blob])).trim();
      await git(dir, ['update-index', '--add', '--cacheinfo', modes.get(remove ?? name) ?? '100644', hash, name], index);
    }
    if (!remove) await git(dir, ['diff', '--cached', '--check', base], index);
    return (await git(dir, ['write-tree'], index)).trim();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}
