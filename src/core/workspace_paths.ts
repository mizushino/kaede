import fs from 'node:fs';
import path from 'node:path';

// Check each existing component, including dangling links and hard-linked
// files. Missing leaves are valid for new files. OS policy covers races.
function checkComponents(target: string) {
  let current = path.parse(target).root;
  for (const part of target.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    const info = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!info) break;
    if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink > 1))) {
      throw new Error('Unsafe workspace path');
    }
  }
}

export function workspacePath(root: string, target: string) {
  const full = path.resolve(root, target);
  const relative = path.relative(root, full);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).some(p => p === '..' || p.toLowerCase() === '.git')) {
    throw new Error('Path outside workspace');
  }
  checkComponents(full);
  return full;
}

export function functionsPath(root: string) {
  return workspacePath(root, path.resolve(process.env.FUNCTIONS_DIR || path.join(root, 'functions')));
}

export function storageRoot(dir: string, state = false) {
  const full = path.resolve(dir);
  const relative = path.relative(process.cwd(), full);
  if (!relative || process.cwd().startsWith(full + path.sep) ||
      full === path.parse(full).root || full.split(path.sep).includes('.git') ||
      /^(src|tests|templates|examples|scripts|assets|node_modules|dist|\.github|\.agents|\.codex)([\\/]|$)/i.test(relative) ||
      (relative === '.kaede' || (!state && relative.startsWith('.kaede' + path.sep)))) {
    throw new Error('Expected a separate workspace or runtime directory');
  }
  checkComponents(full);
  return full;
}
