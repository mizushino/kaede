import { botPaths } from '../core/config.js';
import { timeout } from './control.js';
import { storageRoot } from '../core/workspace_paths.js';
import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';

const run = promisify(execFile);
const identity = ['-c', 'user.name=Kaede Growth', '-c', 'user.email=growth@kaede.invalid'];

export async function git(cwd: string, args: string[], index?: string) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(GIT_|GROWTH_|DISCORD_)/.test(key)) delete env[key];
  }
  return (await run('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'gc.auto=0',
    ...identity, ...args,
  ], {
    cwd, timeout: timeout(90_000), maxBuffer: 4_000_000,
    env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_REPLACE_OBJECTS: '1', ...(index ? { GIT_INDEX_FILE: index } : {}) },
  })).stdout;
}

function settings(env: NodeJS.ProcessEnv) {
  const name = env.AGENT_NAME?.trim();
  if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,49}$/.test(name)) throw new Error('Set a unique AGENT_NAME');
  const repo = env.GROWTH_REPOSITORY?.trim();
  if (repo && (!/^[a-zA-Z0-9-]+\/[a-zA-Z0-9][\w.-]*$/.test(repo) ||
      repo.toLowerCase() === 'mizushino/kaede' || /\.git$/i.test(repo))) throw new Error('Invalid GROWTH_REPOSITORY');
  const dir = storageRoot(botPaths(env).workspace);
  return { name, repo, dir, branch: 'growth/' + name };
}

async function ensureDirectory(dir: string, create = false) {
  let current = path.parse(dir).root;
  for (const part of dir.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    if (create) await fs.mkdir(current, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!(await fs.lstat(current)).isDirectory()) throw new Error('Unsafe workspace directory');
  }
}

/** Explicit operator-only provisioning. Never copy Kaede history or stage live files. */
export async function initWorkspace(env: NodeJS.ProcessEnv, mode: string) {
  const { dir, name, branch, repo } = settings(env);
  if (mode !== 'local' && mode !== 'private') throw new Error('Choose local or private');
  if (mode === 'private' && !repo) throw new Error('Set GROWTH_REPOSITORY');
  await ensureDirectory(dir, true);
  await fs.mkdir(path.join(dir, '.git'), { mode: 0o700 });
  await git(dir, ['init', '-q', '-b', 'main', '--template=']);
  await git(dir, ['commit', '--allow-empty', '-qm', 'Initialize bot workspace']);
  await git(dir, ['branch', branch, 'HEAD']);
  await git(dir, ['config', '--local', 'growth.root', (await git(dir, ['rev-parse', 'HEAD'])).trim()]);
  await git(dir, ['config', '--local', 'growth.agent', name]);
  if (mode === 'private') await connectWorkspace(env, mode);
  return dir;
}

export async function workspace(env: NodeJS.ProcessEnv) {
  const settingsForAgent = settings(env);
  const { dir, name, branch } = settingsForAgent;
  const metadata = path.join(dir, '.git');
  await ensureDirectory(metadata);
  for (const name of ['config', 'objects', 'refs', 'refs/heads', 'refs/heads/growth', 'logs']) {
    const stat = await fs.lstat(path.join(metadata, name)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (stat?.isSymbolicLink()) throw new Error('Unsafe Git metadata');
  }
  const read = async (...args: string[]) => (await git(dir, args)).trim();
  if (await read('rev-parse', '--show-toplevel') !== dir ||
      await read('rev-parse', '--absolute-git-dir') !== metadata ||
      await read('rev-parse', '--path-format=absolute', '--git-common-dir') !== metadata ||
      await read('config', '--local', 'growth.agent') !== name) throw new Error('Wrong workspace');
  const root = await read('config', '--local', 'growth.root');
  const head = await read('rev-parse', 'refs/heads/' + branch);
  const main = await read('rev-parse', 'refs/heads/main');
  if (!root || await read('rev-list', '--max-parents=0', main, head) !== root) throw new Error('Foreign workspace history');
  return { ...settingsForAgent, read, head, main };
}

async function githubRepo(repo: string) {
  const result = await run('gh', ['api', '--hostname', 'github.com', 'repos/' + repo], { timeout: timeout(30_000) });
  const data = JSON.parse(result.stdout);
  if (data.full_name?.toLowerCase() !== repo.toLowerCase() || !data.permissions?.push ||
    data.private !== true || data.fork !== false || !Number.isSafeInteger(data.id)) throw new Error('Expected a writable private non-fork');
  return String(data.id);
}

export async function connectWorkspace(env: NodeJS.ProcessEnv, mode: string) {
  const { dir, repo, read } = await workspace(env);
  if (!repo || !['private', 'existing'].includes(mode)) throw new Error('Set GROWTH_REPOSITORY and choose private or existing');
  if (await read('config', '--local', '--get', 'growth.repository').catch(() => '')) throw new Error('Workspace already connected');
  if (mode === 'private') {
    await run('gh', ['repo', 'create', repo, '--private'], {
      env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' }, timeout: 45_000,
    });
  }
  await git(dir, ['config', '--local', 'growth.id', await githubRepo(repo)]);
  await git(dir, ['config', '--local', 'growth.repository', repo]);
}

export async function publishWorkspace(env: NodeJS.ProcessEnv) {
  const { dir, repo, branch, read, head } = await workspace(env);
  if (env.GROWTH_PUSH !== '1' || !repo || await read('config', '--local', 'growth.repository') !== repo ||
      await read('config', '--local', 'growth.id') !== await githubRepo(repo)) throw new Error('Unverified push destination');
  // Local URL rewriting must not override the destination verified via GitHub.
  const url = 'https://github.com/' + repo + '.git';
  if (/^url\..*\.(?:push)?insteadof$/im.test(await read('config', '--list', '--name-only'))) {
    throw new Error('Unverified push destination');
  }
  await git(dir, ['-c', 'http.followRedirects=false', '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
    'push', url, head + ':refs/heads/' + branch]);
}

// Read HEAD at request time, not when the nightly report runs. Only a checked
// out main counts as deployed. A proposed growth commit has no effect here.
export function activeRevision(env: NodeJS.ProcessEnv) {
  try {
    const { dir } = settings(env);
    const metadata = path.join(dir, '.git');
    if (readFileSync(path.join(metadata, 'HEAD'), 'utf8').trim() !== 'ref: refs/heads/main') return;
    let sha: string | undefined;
    try {
      sha = readFileSync(path.join(metadata, 'refs/heads/main'), 'utf8').trim();
    } catch {
      sha = readFileSync(path.join(metadata, 'packed-refs'), 'utf8').match(/^([a-f0-9]+) refs\/heads\/main$/m)?.[1];
    }
    if (sha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return sha;
  } catch {
    // A workspace without an initialized Git history can still use learning.
  }
}
