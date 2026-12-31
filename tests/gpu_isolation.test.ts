import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { launchRestricted } from '../src/core/isolation.js';

const skip = process.platform !== 'linux' || process.arch !== 'x64';

test('only a local voice runtime with a real Vulkan executable and a device requests GPU access', { skip }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-gpu-'));
  const original = process.env;
  t.after(() => {
    process.env = original;
    fs.rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(process, 'cwd', () => root);
  const exists = fs.existsSync;
  let device = '/dev/dri';
  t.mock.method(fs, 'existsSync', (file: fs.PathLike) =>
    file === '/dev/dri' || file === '/dev/nvidiactl' ? file === device : exists(file));
  const launch = t.mock.method(process as Required<typeof process>, 'execve', () => { throw new Error('captured launch'); });
  const requestsGpu = (entry = 'runtime.ts') => {
    assert.throws(() => launchRestricted(path.join(root, entry)), /captured launch/);
    return JSON.parse(launch.mock.calls.at(-1)!.arguments[1]![4]).voiceGpu;
  };
  process.env = { VOICE_ENABLED: '1' };
  const binary = path.join(root, '.voice/irodori/vulkan/speech');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  assert.equal(requestsGpu(), false);
  fs.writeFileSync(binary, '', { mode: 0o600 });
  assert.equal(requestsGpu(), false);
  fs.chmodSync(binary, 0o700);
  assert.equal(requestsGpu(), true);
  device = '';
  assert.equal(requestsGpu(), false);
  device = '/dev/nvidiactl';
  assert.equal(requestsGpu('runtime.js'), true);
  assert.equal(requestsGpu('growth-runtime.ts'), false);
  process.env.VOICE_ENABLED = '0';
  assert.equal(requestsGpu(), false);
  process.env.VOICE_ENABLED = '1';
  process.env.VOICE_API_BASE_URL = 'https://voice.invalid/v1';
  assert.equal(requestsGpu(), false);
  delete process.env.VOICE_API_BASE_URL;
  fs.renameSync(binary, binary + '.other');
  fs.symlinkSync(binary + '.other', binary);
  assert.equal(requestsGpu(), false);
});

test('both Landlock layers must opt into Vulkan discovery, without granting general device access', { skip }, async () => {
  const guard = path.resolve('scripts/restrict-writes.py');
  const python = '/usr/bin/python3';
  const probe = `
import os, sys
def denied(action, name):
    try:
        action(name)
    except PermissionError:
        return
    raise AssertionError(name)

for path in ("/dev", "/proc", "/sys/class"):
    denied(os.listdir, path)
denied(open, "/proc/self/status")
if os.path.exists("/dev/full"):
    denied(open, "/dev/full")
for path in ("/sys/class/drm", "/etc/vulkan/icd.d"):
    if os.path.isdir(path) and os.path.realpath(path) == path:
        if sys.argv[1] == "yes":
            os.listdir(path)
        else:
            denied(os.listdir, path)
`;
  for (const [parent, worker] of [[false, true], [true, false], [true, true]]) {
    await promisify(execFile)(python, [
      '-I', '-S', guard, JSON.stringify({ roots: [], read: [guard], voiceGpu: parent }),
      python, '-I', '-S', guard, JSON.stringify({ roots: [], read: [], voiceGpu: worker }),
      python, '-I', '-S', '-c', probe, parent && worker ? 'yes' : 'no',
    ], { env: {}, timeout: 5000 });
  }
});

test('voice setup stops before creating a venv or downloading models when the isolation check fails', { skip }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'voice'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync('voice/setup.sh', path.join(root, 'voice/setup.sh'));
  fs.writeFileSync(path.join(root, 'scripts/restrict-writes.py'), 'raise SystemExit(1)\n');
  for (const args of [[], ['--asr-only']]) {
    await assert.rejects(promisify(execFile)('bash', ['voice/setup.sh', ...args], { cwd: root }), /Landlock ABI 3/);
  }
  assert.equal(fs.existsSync(path.join(root, '.voice')), false);
});
