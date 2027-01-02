import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { localVoiceModel } from '../src/core/voice_model.js';

const skip = process.platform !== 'linux';

// Exercise the setup script without a network, model downloads or a real pip install.
function setup(t: TestContext) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-setup-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const bin = path.join(cwd, 'bin');
  const wheel = path.join(cwd, '.voice/venv/lib/python3.12/site-packages/imageio_ffmpeg/binaries/ffmpeg-linux-x86_64-v7.0.2');
  for (const dir of [bin, path.dirname(wheel), 'voice', 'scripts', '.voice/venv/bin']) {
    fs.mkdirSync(path.resolve(cwd, dir), { recursive: true });
  }
  for (const tool of ['dirname', 'mkdir', 'realpath', 'ln']) fs.symlinkSync('/usr/bin/' + tool, path.join(bin, tool));
  fs.symlinkSync('/usr/bin/true', path.join(bin, 'python3'));
  fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/bash\necho "$*"\n', { mode: 0o700 });
  fs.writeFileSync(path.join(cwd, '.voice/venv/bin/python'), `#!/bin/bash
if [[ $* == *imageio-ffmpeg* ]]; then echo "$*"; exit "$PIP_RESULT"; fi
`, { mode: 0o700 });
  for (const stub of ['scripts/restrict-writes.py', 'voice/setup-asr.sh', 'voice/setup-irodori.sh']) {
    fs.writeFileSync(path.join(cwd, stub), '');
  }
  fs.copyFileSync('voice/setup.sh', path.join(cwd, 'voice/setup.sh'));
  const run = (args: string[] = [], pipResult = 0) => promisify(execFile)('/bin/bash', ['voice/setup.sh', ...args], {
    cwd, env: { PATH: bin, IMAGEIO_FFMPEG_EXE: '/usr/bin/true', PIP_RESULT: String(pipResult) },
  });
  return { cwd, bin, wheel, run, link: path.join(cwd, '.voice/venv/bin/ffmpeg'), refs: path.join(cwd, '.voice/references') };
}

test('local setup installs and checks just the selected GGUF, defaulting to PDD2', { skip }, async t => {
  const { cwd, bin, run } = setup(t);
  for (const tool of ['tar', 'ffmpeg']) fs.symlinkSync('/usr/bin/true', path.join(bin, tool));
  fs.writeFileSync(path.join(bin, 'uname'), '#!/bin/bash\necho Linux x86_64\n', { mode: 0o700 });
  fs.copyFileSync('voice/setup-irodori.sh', path.join(cwd, 'voice/setup-irodori.sh'));
  fs.writeFileSync(path.join(cwd, 'voice/download.sh'), `
download() {
  if [[ $2 == *.gguf ]]; then echo "$1 $2 $3"; fi
}
`);
  assert.equal((await run(['--asr-only'])).stdout.trim(), 'run voice:check -- --asr-only');
  for (const args of [[], ['--model', 'pdd2'], ['--model', 'pdd4']]) {
    const steps = args[1] === 'pdd4' ? 4 : 2;
    const { file } = localVoiceModel({ VOICE_LOCAL_MODEL: args[1] });
    const [revision, sha] = steps === 2
      ? ['e74afc94f947742e59ffbbcd85f5ce6c851b72a5', 'de80a83609274d9808ea59ddcafdf5ec6208b5e7c73aa273493a7b4250f59976']
      : ['555e378bc9b97d75ea17888bfc2c03dcd256d479', '33b87bec3b9bcc7d777b7ecdaebd2b987584883098e119949f9aaf40cb3ad25d'];
    const { stdout } = await run(args);
    assert.deepEqual(stdout.trim().split('\n'), [
      `https://huggingface.co/sakasegawa/Irodori-TTS-v5-Small-PDD-${steps}step-GGUF/resolve/${revision}/${file} ${file} ${sha}`,
      ['run voice:check --', ...args].join(' '),
    ]);
  }
  for (const args of [['--model'], ['--model', 'other'], ['--asr-only', '--model', 'pdd4']]) {
    await assert.rejects(run(args), /Usage/);
  }
});

test('ASR-only setup skips reference files and local setup reuses PATH FFmpeg', { skip }, async t => {
  const { run, bin, link, refs } = setup(t);
  assert.equal((await run(['--asr-only'])).stdout.trim(), 'run voice:check -- --asr-only');
  assert.equal(fs.existsSync(refs), false);
  fs.symlinkSync('/usr/bin/true', path.join(bin, 'ffmpeg'));
  assert.equal((await run()).stdout.trim(), 'run voice:check --');
  assert.ok(fs.statSync(refs).isDirectory());
  assert.equal(fs.existsSync(link), false);
});

test('local setup links only the bundled FFmpeg and reuses it on subsequent runs', { skip }, async t => {
  const { run, wheel, link } = setup(t);
  fs.copyFileSync('/usr/bin/true', wheel);
  fs.symlinkSync('../lib/previous-version', link);
  const { stdout, stderr } = await run();
  assert.match(stdout, /pip install --no-deps .*--only-binary=:all: imageio-ffmpeg==0\.6\.0/);
  assert.equal(stderr, '');
  assert.equal(fs.realpathSync(link), wheel);
  assert.equal((await run()).stdout.trim(), 'run voice:check --');
});

test('setup warns and continues if the wheel is unavailable or redirects outside the venv', { skip }, async t => {
  const { run, wheel, link } = setup(t);
  fs.symlinkSync('/usr/bin/true', wheel);
  for (const status of [1, 0]) {
    const { stdout, stderr } = await run([], status);
    assert.match(stderr, /FFmpeg.*WAV.*ffmpeg/);
    assert.match(stdout, /run voice:check/);
    assert.equal(fs.existsSync(link), false);
  }
});
