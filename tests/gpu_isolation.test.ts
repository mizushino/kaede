import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { launchRestricted } from '../src/core/isolation.js';

const skip = process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch);

test('only a local voice runtime with a real GPU executable and a device requests GPU access', { skip }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-gpu-'));
  const original = process.env;
  t.after(() => {
    process.env = original;
    fs.rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(process, 'cwd', () => root);
  const exists = fs.existsSync;
  const jetson = process.arch === 'arm64';
  let device = jetson ? '/dev/nvhost-ctrl-gpu' : '/dev/dri';
  t.mock.method(fs, 'existsSync', (file: fs.PathLike) =>
    String(file).startsWith('/dev/') ? file === device : exists(file));
  const launch = t.mock.method(process as Required<typeof process>, 'execve', () => { throw new Error('captured launch'); });
  const requestsGpu = (entry = 'runtime.ts') => {
    assert.throws(() => launchRestricted(path.join(root, entry)), /captured launch/);
    return JSON.parse(launch.mock.calls.at(-1)!.arguments[1]![4]).voiceGpu;
  };
  process.env = { VOICE_ENABLED: '1' };
  const binary = path.join(root, '.voice/irodori', jetson ? 'cuda' : 'vulkan', 'speech');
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
      '-I', '-S', '-W', 'error::DeprecationWarning', guard, JSON.stringify({ roots: [], read: [guard], voiceGpu: parent }),
      python, '-I', '-S', guard, JSON.stringify({ roots: [], read: [], voiceGpu: worker }),
      python, '-I', '-S', '-c', probe, parent && worker && process.arch === 'x64' ? 'yes' : 'no',
    ], { env: {}, timeout: 5000 });
  }
});

test('the Jetson policy restricts dynamic device numbers to root-owned GPU nodes and resolves only CUDA library paths', { skip }, async () => {
  const probe = `
import os, runpy, stat, sys
from types import SimpleNamespace

# Apply the normal empty policy in this child and inspect the Jetson rules
# with synthetic devices, so this test needs neither root nor Jetson hardware.
sys.argv = ["scripts/restrict-writes.py", '{"roots":[],"read":[]}', "/usr/bin/true"]
os.execv = lambda *args: None
guard = runpy.run_path(sys.argv[0])
def device(path):
    if path == "/dev/nvmap":
        return SimpleNamespace(st_uid=0, st_mode=stat.S_IFCHR, st_rdev=os.makedev(10, 124))
    if path == "/dev/nvhost-gpu":
        return SimpleNamespace(st_uid=0, st_mode=stat.S_IFLNK)
    if path == "/dev/nvhost-tsg-gpu":
        return SimpleNamespace(st_uid=1000, st_mode=stat.S_IFCHR)
    if path.startswith("/dev/nvgpu/"):
        raise FileNotFoundError(path)
    return SimpleNamespace(st_uid=0, st_mode=stat.S_IFCHR, st_rdev=os.makedev(505, 2))
os.lstat = device
os.path.realpath = lambda path: path.replace("cuda/", "cuda-13.2/") if "aarch64" in path else "/etc"
rules = {}
guard["allow_jetson_cuda"](lambda path, access, number=None: rules.update({path: (access, number)}))
rw = guard["READ_FILE"] | guard["WRITE_FILE"]
assert rules == {
    "/dev/nvmap": (rw, os.makedev(10, 124)),
    "/dev/nvhost-ctrl-gpu": (rw, os.makedev(505, 2)),
    "/dev/nvhost-as-gpu": (rw, os.makedev(505, 2)),
    "/usr/local/cuda-13.2/targets/aarch64-linux/lib": (guard["READ_FILE"], None),
}, rules
`;
  await promisify(execFile)('/usr/bin/python3', ['-I', '-S', '-c', probe], { env: {}, timeout: 5000 });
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
