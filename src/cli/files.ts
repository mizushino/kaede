import {
  appendFileSync, closeSync, constants, fstatSync, openSync, readSync, realpathSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, rmdirSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { createHash } from 'node:crypto';
import { botId, isSecretKey, validatePolicy } from '../core/config.js';
import { acquireFileLock } from '../core/file_lock.js';
import { OperatorError } from './dialog.js';

export const validName = (value: string) => botId.test(value);

export function locations(root: string, id: string) {
  if (!validName(id)) throw new OperatorError('Bot 名は英数字で始まる英数字、_、- の 1〜50 文字です。');
  return {
    root, id,
    work: path.join(root, 'workspace', id),
    state: path.join(root, '.kaede', id),
    backups: path.join(root, '.kaede', '.backups', id),
    template: path.join(root, 'templates', 'default'),
  };
}
export type Paths = ReturnType<typeof locations>;

// Operator commands run outside Landlock. Never follow a workspace link or
// silently skip an unreadable file during a backup or migration.
export function safePath(file: string) {
  const full = path.resolve(file);
  let current = path.parse(full).root;
  for (const part of full.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) break;
    if (!info.isDirectory() && !(info.isFile() && info.nlink === 1)) {
      throw new OperatorError('リンクまたは特殊ファイルがあるため処理できません。');
    }
  }
  return full;
}

export function write(file: string, contents: string) {
  writeFileSync(safePath(file), contents, { flag: 'wx', mode: 0o600 });
}

export function mkdir(dir: string) {
  mkdirSync(safePath(dir), { recursive: true, mode: 0o700 });
}

export function read(file: string) {
  return readFileSync(safePath(file), 'utf8');
}

export function json(data: unknown) {
  return JSON.stringify(data, null, 2) + '\n';
}

export type Values = Record<string, string>;

export function readSettings(state: string) {
  const policy = validatePolicy(JSON.parse(read(path.join(state, 'policy.json'))));
  const secrets = parseEnv(read(path.join(state, '.env'))) as Values;
  if (Object.keys(secrets).some(k => !isSecretKey(k))) throw new OperatorError('認証ファイルの設定名を確認してください。');
  return { policy, secrets };
}

export function encodeSecrets(values: Values) {
  return Object.entries(values).map(([key, value]) => {
    if (!isSecretKey(key) || /[\r\n\0]/.test(value)) {
      throw new OperatorError('認証情報の形式を確認してください。');
    }
    const quote = ["'", '"', '`'].find(q => !value.includes(q));
    if (!quote) throw new OperatorError('認証情報に使用できない文字が含まれています。');
    const line = key + '=' + quote + value + quote + '\n';
    if (parseEnv(line)[key] !== value) throw new OperatorError('認証情報を安全に保存できません。');
    return line;
  }).join('');
}

// Copy regular files in bounded chunks, including large Git packfiles. Check
// the opened descriptor too in case a path changed after the directory walk.
export function copyAndHash(from: string, to?: string) {
  const fd = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let destination: number | undefined;
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 ||
        (process.platform === 'linux' && realpathSync('/proc/self/fd/' + fd) !== from)) {
      throw new OperatorError('ファイルの種類または参照先が変わったため中止しました。');
    }
    if (to) destination = openSync(safePath(to), 'wx', info.mode & 0o100 ? 0o700 : 0o600);
    const digest = createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(info.size + 1, 65536));
    for (;;) {
      const size = readSync(fd, buffer);
      if (!size) break;
      const chunk = buffer.subarray(0, size);
      if (destination !== undefined) writeFileSync(destination, chunk);
      digest.update(chunk);
    }
    return digest.digest('hex');
  } finally {
    closeSync(fd);
    if (destination !== undefined) closeSync(destination);
  }
}

// Only track the four files setup can replace. Do not read arbitrarily large
// broken conversation files just to check whether they changed during a dialog.
export function watchSettings(p: Paths) {
  const files = [[p.state, '.env'], [p.state, 'policy.json'], [p.work, 'config.json'], [p.work, 'personality.md']];
  function revision() {
    return files.map(([dir, name]) => {
      try {
        const file = safePath(path.join(dir, name));
        const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (!info) return;
        if (!info.isFile()) throw new Error();
        const hash = info.size <= 65536n ? copyAndHash(file) : '';
        return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs, hash].join('/');
      } catch {
        throw new OperatorError(name + ' の読み取り権限、リンク、ファイルの種類を確認してください。');
      }
    });
  }
  const initial = revision();
  return () => {
    if (revision().some((value, i) => value !== initial[i])) {
      throw new OperatorError('対話中に設定が変更されたため保存を中止しました。最新の設定で setup をやり直してください。');
    }
  };
}

// Return a deterministic digest of the directory as well as its regular file
// names. Staging and verifying copies use the same strict filesystem rules.
export function tree(source: string, destination?: string) {
  const digest = createHash('sha256');
  const files: string[] = [];
  function visit(relative: string) {
    const from = safePath(path.join(source, relative));
    const to = destination && path.join(destination, relative);
    const info = lstatSync(from);
    if (info.isDirectory()) {
      if (to) mkdir(to);
      digest.update(JSON.stringify(['dir', relative]));
      for (const child of readdirSync(from).sort()) visit(path.join(relative, child));
    } else {
      if (!relative) throw new OperatorError('ディレクトリを確認してください。');
      files.push(relative);
      const hash = copyAndHash(from, to);
      digest.update(JSON.stringify(['file', relative, info.mode & 0o100, hash]));
    }
  }
  visit('');
  return { files, digest: digest.digest('hex') };
}

export function managementWarning(root: string, id: string) {
  const legacy = safePath(path.join(root, '.kaede', '.manage.lock'));
  if (lstatSync(legacy, { throwIfNoEntry: false })?.isDirectory()) {
    return '旧形式の .kaede/.manage.lock があります。管理処理の停止と workspace-staging-* の原本を確認後、ロックディレクトリを退避してください。';
  }
  if (!validName(id)) return;
  const prefix = 'workspace-staging-' + id + '.';
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith(prefix) && /^[a-zA-Z0-9]{6}$/.test(entry.name.slice(prefix.length)) &&
        existsSync(safePath(path.join(root, entry.name, 'moves.jsonl')))) {
      return '管理処理が実行中または中断されています。停止を確認し、' + entry.name +
        '/moves.jsonl と原本を照合して復旧後、作業ディレクトリを退避してください。';
    }
  }
}

export async function transaction(p: Paths, perform: (
  stage: string, move: (from: string, to: string, replace?: boolean) => void,
) => Promise<void>) {
  const base = path.join(p.root, '.kaede');
  mkdir(base);
  let release: () => void;
  try { release = acquireFileLock(path.join(base, '.manage.lock')); }
  catch { throw new OperatorError(managementWarning(p.root, p.id) ?? '他の管理処理が実行中か、.kaede に書き込めません。'); }
  const undo: (() => void)[] = [];
  let stage: string | undefined;
  let preserve = false;
  try {
    const warning = managementWarning(p.root, p.id);
    if (warning) throw new OperatorError(warning);
    stage = mkdtempSync(path.join(p.root, 'workspace-staging-' + p.id + '.'));
    // Record intent before each move. A crash can leave either path in
    // place, so never replay, discard or overwrite the originals blindly.
    const journal = path.join(stage, 'moves.jsonl');
    function transfer(from: string, to: string) {
      const record = { from: path.relative(p.root, from), to: path.relative(p.root, to) };
      appendFileSync(journal, JSON.stringify(record) + '\n', { mode: 0o600, flush: true });
      renameSync(from, to);
      undo.push(() => renameSync(to, from));
    }
    function move(from: string, to: string, replace = false) {
      safePath(from);
      safePath(to);
      const parent = path.dirname(to);
      if (!existsSync(parent)) {
        mkdir(parent);
        undo.push(() => rmdirSync(parent));
      }
      if (existsSync(to)) {
        if (!replace) throw new OperatorError('保存先は既に存在します。上書きせず中止しました。');
        const saved = path.join(stage!, 'prior-' + undo.length);
        transfer(to, saved);
      }
      transfer(from, to);
    }
    await perform(stage, move);
  } catch (error) {
    for (const rollback of undo.reverse()) {
      try { rollback(); } catch { preserve = true; }
    }
    if (preserve) throw new OperatorError('復旧を完了できませんでした。workspace-staging-* に原本を保管しています。');
    throw error;
  } finally {
    try {
      if (stage && !preserve) rmSync(stage, { recursive: true, force: true });
    } finally { release(); }
  }
}
