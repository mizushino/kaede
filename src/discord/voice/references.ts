import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { localVoiceModel } from '../../core/voice_model.js';
import { localVoiceName } from '../../core/config.js';
import { workspacePath } from '../../core/workspace_paths.js';

export type VoiceReferences = Record<string, string>;

const formats = { wav: 'wav', mp3: 'mp3', ogg: 'ogg', opus: 'ogg', m4a: 'mov', flac: 'flac', aac: 'aac' };
const guard = fileURLToPath(new URL('../../../scripts/restrict-writes.py', import.meta.url));
const run = promisify(execFile);
const maxInput = 64 * 1024 * 1024;
const maxVoice = 4 * 1024 * 1024;
class InvalidReference extends Error {}

// Snapshot the exact bytes we hash. Never pass a live, operator-supplied path
// to either decoder or allow a growing file to exceed the size budget.
function snapshot(file: string, limit: number) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || fs.realpathSync('/proc/self/fd/' + fd) !== file) throw new Error();
    if (!info.size || info.size > limit) {
      if (limit === maxInput) throw new InvalidReference('空でない 64 MiB 以下の音声を指定してください。');
      throw new Error();
    }
    const data = Buffer.allocUnsafe(info.size);
    for (let offset = 0; offset < data.length;) {
      const n = fs.readSync(fd, data, offset, data.length - offset, null);
      if (!n) throw new Error();
      offset += n;
    }
    if (fs.fstatSync(fd).ctimeMs !== info.ctimeMs) throw new Error();
    return data;
  } finally {
    fs.closeSync(fd);
  }
}

function ffmpeg(root: string) {
  const local = path.resolve(root, '.voice/venv');
  const fallback = path.join(local, 'bin');
  for (const dir of [...(process.env.PATH ?? '/usr/bin:/bin').split(path.delimiter), fallback]) {
    if (!path.isAbsolute(dir)) continue;
    try {
      const bin = fs.realpathSync(path.join(dir, 'ffmpeg'));
      if (path.resolve(dir) === fallback) workspacePath(local, bin);
      if (!fs.statSync(bin).isFile()) continue;
      fs.accessSync(bin, fs.constants.X_OK);
      return bin;
    } catch { /* Try the next PATH entry. */ }
  }
  throw new InvalidReference('FFmpeg が必要です。npm run voice:setup を実行するか ffmpeg をインストールしてください。');
}

// Startup runs before the bot's sandbox. Give each child just its executable,
// the private staging directory and (only for irodori-cpu) the codec model.
async function convert(stage: string, bin: string, args: string[], model?: string) {
  const policy = { roots: [stage], read: model ? [bin, model] : [bin] };
  try {
    await run('/usr/bin/python3', ['-I', '-S', guard, JSON.stringify(policy), bin, ...args], {
      cwd: stage, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      timeout: model ? 120_000 : 30_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    });
  } catch {
    throw new InvalidReference(model
      ? '音声が 120 秒以内か、npm run voice:setup が完了しているかを確認してください。'
      : 'FFmpeg で変換できません。ファイルの形式と内容を確認してください。');
  }
}

function voiceDigest(file: string) {
  const data = snapshot(file, maxVoice);
  if (data.toString('utf8', 0, 4) !== 'GGUF') throw new Error();
  return createHash('sha256').update(data).digest('hex');
}

async function prepare(root: string, file: string, modelFile: string) {
  const format = path.extname(file).slice(1).toLowerCase() as keyof typeof formats;
  const input = snapshot(file, maxInput);
  const key = createHash('sha256').update(`v1:${modelFile}:${format}:`).update(input).digest('hex');
  const dir = workspacePath(root, '.voice/irodori');
  const cache = workspacePath(dir, 'references');
  const output = workspacePath(cache, key + '.voice.gguf');
  const sha = workspacePath(cache, path.basename(output) + '.sha256');
  if (fs.existsSync(output) && fs.existsSync(sha)) {
    try {
      if (snapshot(sha, 64).toString() === voiceDigest(output)) return output;
    } catch { /* Rebuild incomplete or damaged cache entries from the recording. */ }
  }
  const model = workspacePath(dir, modelFile);
  const encoder = workspacePath(dir, 'irodori-cpu');
  fs.mkdirSync(cache, { mode: 0o700, recursive: true });
  const stage = fs.mkdtempSync(path.join(cache, '.stage-'));
  try {
    const source = path.join(stage, 'input.' + format);
    fs.writeFileSync(source, input, { flag: 'wx', mode: 0o600 });
    const wav = path.join(stage, 'input.wav');
    if (format !== 'wav') {
      // Pin the demuxer (no playlists) and disallow MOV external data.
      // One second over the encoder's limit lets it reject overlong files.
      await convert(stage, ffmpeg(root), [
        '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file', '-f', formats[format],
        ...(format === 'm4a' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
        '-i', source, '-map', '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1',
        '-t', '121', '-fs', '12000000', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', wav,
      ]);
    }
    const voice = path.join(stage, 'out.voice.gguf');
    await convert(stage, encoder, ['voice', '--model', model, wav, voice], model);
    const digest = voiceDigest(voice);
    const checksum = path.join(stage, 'out.sha256');
    fs.writeFileSync(checksum, digest, { flag: 'wx', mode: 0o600 });
    fs.chmodSync(voice, 0o600);
    // Concurrent launches can only publish complete encodings of the same
    // recording. A replacement recording never changes a running bot's file.
    fs.renameSync(voice, output);
    fs.renameSync(checksum, sha);
    return output;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

export async function prepareVoiceReferences(root = process.cwd(), warn: (message: string) => void = console.warn,
  env: NodeJS.ProcessEnv = process.env): Promise<VoiceReferences> {
  const model = localVoiceModel(env);
  const references: VoiceReferences = Object.create(null);
  let dir: string, files: string[];
  try {
    dir = workspacePath(root, '.voice/references');
    if (!fs.existsSync(dir)) return references;
    files = fs.readdirSync(dir);
  } catch {
    warn('[Voice] .voice/references/ を読み込めません。リンクと権限を確認してください。');
    return references;
  }
  const filesByName = new Map<string, string | null>();
  for (const file of files.sort()) {
    const ext = path.extname(file);
    if (!Object.hasOwn(formats, ext.slice(1).toLowerCase())) continue;
    const name = localVoiceName.safeParse(path.basename(file, ext).normalize('NFC'));
    if (!name.success) {
      warn('[Voice] 参照音声の名前を確認してください。拡張子を除いて 1〜100 文字で、custom は予約済みです。');
      continue;
    }
    filesByName.set(name.data, filesByName.has(name.data) ? null : file);
  }
  // The launcher passes this JSON in a single environment variable. Keep
  // room for its key and terminating NUL below Linux's per-string limit.
  let bytes = 1; // Count the opening brace, then each entry and a comma or closing brace.
  for (const [name, file] of filesByName) {
    try {
      if (!file) throw new InvalidReference('拡張子を除いた名前が重複しています。別の名前を付けてください。');
      const voice = await prepare(root, workspacePath(dir, file), model.file);
      bytes += Buffer.byteLength(JSON.stringify({ [name]: voice })) - 1;
      if (bytes > 96 * 1024) {
        warn('[Voice] 参照音声の一覧が大きすぎるため、残りの登録を省略しました。音声の数を減らしてください。');
        break;
      }
      references[name] = voice;
    } catch (error) {
      const reason = error instanceof InvalidReference ? error.message : 'ファイルの種類、リンク、アクセス権を確認してください。';
      warn(`[Voice] 参照音声 ${JSON.stringify(name)} を登録できません。${reason}`);
    }
  }
  return references;
}
