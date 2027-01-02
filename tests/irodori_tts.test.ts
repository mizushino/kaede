import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { IrodoriTTS } from '../src/discord/voice/irodori_tts.js';
import { createSpeech, LocalASR } from '../src/discord/voice/speech.js';

const ready = { type: 'ready', protocol: 4, model: { name: 'irodori-tts-v5-pdd2', sample_rate: 48_000 } };
const gpuReady = { ...ready, model: { name: 'Irodori-TTS-v5-Small-PDD-2step', sample_rate: 48_000, device: 'Vulkan0' } };

// Run the real launchers and sandbox with tiny stand-ins for both models.
test('without an API, Irodori runs offline alongside ASR and a TTS interrupt preserves active speakers',
  { skip: process.platform !== 'linux' }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'irodori-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const dir of ['voice', 'scripts', '.voice/venv/bin', '.voice/irodori']) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    fs.copyFileSync('scripts/restrict-writes.py', path.join(root, 'scripts/restrict-writes.py'));
    fs.symlinkSync('/usr/bin/python3', path.join(root, '.voice/venv/bin/python'));
    fs.writeFileSync(path.join(root, 'voice/description.txt'), '穏やかな声。\n');
    fs.writeFileSync(path.join(root, 'voice/worker.py'), `
import json, sys
for line in sys.stdin:
    op = json.loads(line)["op"]
    print(json.dumps({"ready": "ready", "asr_stream_ready": "ready", "asr_push": "ok",
                       "asr_finish": "聞こえます"}[op]), flush=True)
`);
    fs.writeFileSync(path.join(root, '.voice/irodori/irodori-cpu'), `#!/usr/bin/python3 -IB
import json, os, sys
assert sys.argv[1] == "worker" and os.path.isabs(sys.argv[2])
assert sys.argv[2].endswith("/irodori/Irodori-TTS-1.3B-PDD-2step-v5-Q8_0.gguf")
assert sys.argv[3:] == ["--codec-decoder", "w384-48k"]
assert "VOICE_API_KEY" not in os.environ and "DISCORD_BOT_TOKEN" not in os.environ
print('${JSON.stringify(ready)}', flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req["text"] == "wait":
        continue
    key = req["id"]
    assert req == {"type": "synthesize", "id": key, "text": "[shy] <soft>こんにちは。</soft>",
                   "voice": "none", "voice_caption": "穏やかな声。", "language": "ja", "seed": 42}
    for i, pcm in enumerate(["AID/fw==", "/f8="]):
        print(json.dumps({"type": "chunk", "id": key, "seq": i, "pcm": pcm}))
    print(json.dumps({"type": "end", "id": key, "samples": 3, "stop": "complete"}), flush=True)
`, { mode: 0o700 });
    const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network'); });
    const speech = createSpeech({ VOICE_ENABLED: '1', VOICE_API_KEY: 'unused' }, root);
    t.after(() => speech.close());
    const signal = AbortSignal.timeout(10_000);
    assert.equal(speech.remoteVoice, undefined);
    assert.equal(speech.localModel, 'PDD2');
    assert.throws(() => speech.forVoice('unknown'), /Unknown local voice/);
    await speech.ready(signal);
    assert.equal(speech.localDevice, 'CPU');
    const stream = speech.startRecognition!(signal)!;
    const controller = new AbortController();
    const pending = speech.synthesize('wait', controller.signal);
    stream.push(Buffer.from([1, 0]));
    assert.equal(await stream.finish(), '聞こえます');
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    const output = await speech.forVoice('custom').synthesize('[shy] <soft>こんにちは。</soft>', signal);
    assert.deepEqual(Array.from({ length: output.length / 2 }, (_, i) => output.readInt16LE(i * 2)),
      [-32768, -32768, 32767, 32767, -3, -3]);
    assert.equal(fetch.mock.callCount(), 0);
  });

for (const [arch, backend, device, node, steps, decoder] of [
  ['x64', 'vulkan', 'Vulkan0', '/dev/dri', 2, 'w384-48k'],
  ['x64', 'vulkan', 'Vulkan0', '/dev/dri', 4, 'w768-48k'],
  ['arm64', 'cuda', 'CUDA0', '/dev/nvhost-ctrl-gpu', 2, 'w384-48k'],
  ['arm64', 'cuda', 'CUDA0', '/dev/nvhost-ctrl-gpu', 4, 'w768-48k'],
] as const) {
  test(`a detected ${backend} worker uses PDD${steps} and keeps its model and decoder on CPU fallback`,
    { skip: process.platform !== 'linux' }, async t => {
    const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')!;
    Object.defineProperty(process, 'arch', { value: arch });
    t.after(() => { Object.defineProperty(process, 'arch', originalArch); });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'irodori-gpu-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dir = '.voice/irodori/' + backend;
    for (const folder of ['voice', 'scripts', dir]) {
      fs.mkdirSync(path.join(root, folder), { recursive: true });
    }
    fs.copyFileSync('scripts/restrict-writes.py', path.join(root, 'scripts/restrict-writes.py'));
    const file = `/irodori/Irodori-TTS-1.3B-PDD-${steps}step-v5-Q8_0.gguf`;
    const greeting = { ...gpuReady, model: { ...gpuReady.model, name: `Irodori-TTS-v5-Small-PDD-${steps}step`, device } };
    const fallback = { ...ready, model: { ...ready.model, name: `irodori-tts-v5-pdd${steps}` } };
    const refs = { 'あおい = 2': path.join(root, '.voice/irodori/a.gguf'), 'none': path.join(root, '.voice/irodori/b.gguf') };
    for (const file of Object.values(refs)) fs.writeFileSync(file, 'GGUF');
    fs.writeFileSync(path.join(root, dir, 'speech'), `#!/usr/bin/python3 -IB
import base64, json, os, sys
assert sys.argv[1] == 'worker' and os.path.isabs(sys.argv[2])
assert sys.argv[2].endswith('${file}')
assert sys.argv[3:7] == ['--codec-decoder', '${decoder}', '--device', 'gpu']
assert sys.argv[7:] == ['--add-voice', 'ref0=${refs['あおい = 2']}', '--add-voice', 'ref1=${refs.none}']
assert 'VOICE_API_KEY' not in os.environ and 'DISCORD_BOT_TOKEN' not in os.environ
print('${JSON.stringify(greeting)}', flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req['text'] == 'fallback':
        sys.exit(1)
    if req['voice'] == 'none':
        assert req['voice_caption'] == '柔らかい声。' and req['text'] == '[calm] こんにちは。'
    else:
        assert 'voice_caption' not in req and req['voice'] == {'first': 'ref0', 'second': 'ref1'}[req['text']]
    key = req['id']
    print(json.dumps(dict(type='progress', id=key, done=0.5)))
    pcm = base64.b64encode(bytes([3, 0]) * 92160).decode()
    print(json.dumps(dict(type='chunk', id=key, seq=0, pcm=pcm)))
    print(json.dumps(dict(type='end', id=key, samples=92160, stop='complete')), flush=True)
`, { mode: 0o700 });
    fs.writeFileSync(path.join(root, '.voice/irodori/irodori-cpu'), `#!/usr/bin/python3 -IB
import json, sys
assert sys.argv[2].endswith('${file}')
assert sys.argv[3:5] == ['--codec-decoder', '${decoder}']
assert sys.argv[5:] == ['--add-voice', 'ref0=${refs['あおい = 2']}', '--add-voice', 'ref1=${refs.none}']
print('${JSON.stringify(fallback)}', flush=True)
for line in sys.stdin:
    req = json.loads(line)
    assert req['voice'] == 'ref1' and 'voice_caption' not in req
    print(json.dumps(dict(type='chunk', id=req['id'], seq=0, pcm='YwA=')))
    print(json.dumps(dict(type='end', id=req['id'], samples=1, stop='complete')), flush=True)
`, { mode: 0o700 });
    const exists = fs.existsSync;
    t.mock.method(fs, 'existsSync', (file: fs.PathLike) => file === node || exists(file));
    t.mock.method(LocalASR.prototype, 'ready', async () => {});
    const speech = createSpeech({
      VOICE_ENABLED: '1', VOICE_LOCAL_MODEL: `pdd${steps}`, KAEDE_VOICE_REFERENCES: JSON.stringify(refs),
    }, root);
    assert.equal(speech.localModel, `PDD${steps}`);
    t.after(() => speech.close());
    const signal = AbortSignal.timeout(10_000);
    assert.equal(speech.localDevice, undefined);
    assert.deepEqual(speech.localVoices, Object.keys(refs));
    assert.equal(speech.remoteVoice, undefined);
    assert.throws(() => speech.forVoice('constructor'), /Unknown local voice/);
    await speech.ready(signal);
    assert.equal(speech.localDevice, 'GPU');
    const first = speech.forVoice('あおい = 2');
    const second = speech.forVoice('none');
    assert.throws(() => speech.forVoice('custom'), { code: 'ENOENT' });
    await first.synthesize('first', signal);
    fs.writeFileSync(path.join(root, 'voice/description.txt'), '柔らかい声。');
    const [audio] = await Promise.all([
      speech.forVoice('custom').synthesize('[calm] こんにちは。', signal),
      first.synthesize('first', signal),
      second.stream('second', signal, () => {}),
    ]);
    assert.equal(audio.length, 92160 * 4);
    assert.equal(audio.readInt16LE(2), 3);
    assert.equal(speech.localDevice, 'GPU');
    assert.equal((await second.synthesize('fallback', signal)).readInt16LE(), 99);
    assert.equal(speech.localDevice, 'CPU');
    speech.close();
    assert.equal(speech.localDevice, undefined);
  });
}

function fixture(t: TestContext, greeting = ready, gpu?: () => ReturnType<typeof launchStandIn>) {
  const launch = t.mock.fn(() => spawn(process.execPath, ['-e', `
    console.log('${JSON.stringify(greeting)}');
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, text } = JSON.parse(line);
      const send = object => console.log(JSON.stringify({ id, ...object }));
      if (text === 'crash') process.exit(1);
      if (text === 'fail') return send({ type: 'error', error: 'private' });
      if (text === 'broken') return console.log('private');
      const pcm = text === 'silent' ? 'AAA=' : text === 'odd' ? 'AQ==' :
        text === 'bad' ? '!!!!' : Buffer.from([Number(id), 0]).toString('base64');
      send({ type: 'chunk', id: text === 'stale' ? 'stale' : id, seq: text === 'gap' ? 1 : 0, pcm });
      send({ type: 'end', samples: text === 'short' ? 2 : 1, stop: text === 'cut' ? 'limit' : 'complete' });
    });
  `], { stdio: ['pipe', 'pipe', 'ignore'] }));
  const tts = new IrodoriTTS(process.cwd(), {}, undefined, launch, gpu);
  t.after(() => tts.close());
  return { launch, tts, signal: AbortSignal.timeout(10_000) };
}

function launchStandIn(greeting: object) {
  return spawn(process.execPath, ['-e', `
    console.log('${JSON.stringify(greeting)}');
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, text } = JSON.parse(line);
      if (text === 'wait') return console.log(JSON.stringify({ type: 'progress', id, done: 0.1 }));
      const pcm = text === 'short prefix' ? 'YwA=' : 'YwBkAA==';
      console.log(JSON.stringify({ type: 'chunk', id, seq: 0, pcm }));
      if (text !== 'live') process.exit(1);
    });
  `], { stdio: ['pipe', 'pipe', 'ignore'] });
}

test('incompatible or unavailable Vulkan falls back once per session and rechecks after close', async t => {
  const launchGpu = t.mock.fn(() => launchStandIn({ ...gpuReady, model: { ...gpuReady.model, device: 'CPU' } }));
  const { tts, launch, signal } = fixture(t, ready, launchGpu);
  await Promise.all([tts.ready(signal), tts.ready(signal)]);
  assert.equal(tts.device, 'CPU');
  assert.equal(launchGpu.mock.callCount(), 1);
  assert.equal(launch.mock.callCount(), 1);
  await assert.rejects(tts.synthesize('fail', signal));
  await tts.ready(signal);
  assert.equal(launchGpu.mock.callCount(), 1);
  tts.close();
  launchGpu.mock.mockImplementation(() => launchStandIn(gpuReady));
  await tts.ready(signal);
  assert.equal(tts.device, 'GPU');
  assert.equal(launchGpu.mock.callCount(), 2);
});

test('a failed Vulkan synthesis discards partial samples and retries the same turn on CPU before queued turns', async t => {
  const gpu = t.mock.fn(() => launchStandIn(gpuReady));
  const { tts, launch, signal } = fixture(t, ready, gpu);
  await tts.ready(signal);
  assert.equal(tts.device, 'GPU');
  const outputs = await Promise.all(['先', '次'].map(text => tts.synthesize(text, signal)));
  assert.deepEqual(outputs.map(audio => [audio.length, audio.readInt16LE()]), [[4, 2], [4, 3]]);
  assert.equal(tts.device, 'CPU');
  assert.equal(gpu.mock.callCount(), 1);
  assert.equal(launch.mock.callCount(), 1);
});

test('Irodori streams stereo before end and can interrupt the worker from the first chunk', async t => {
  const gpu = t.mock.fn(() => launchStandIn(gpuReady));
  const { tts, launch, signal } = fixture(t, ready, gpu);
  const controller = new AbortController();
  const output: Buffer[] = [];
  // The live worker withholds its end message indefinitely.
  const pending = tts.stream('live', AbortSignal.any([signal, controller.signal]), pcm => {
    output.push(pcm);
    controller.abort();
  });
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(Buffer.concat(output), Buffer.from([99, 0, 99, 0, 100, 0, 100, 0]));
  await tts.ready(signal);
  assert.equal(tts.device, 'GPU');
  assert.equal(launch.mock.callCount(), 0);
});

test('a GPU failure before the first emitted sample retries the stream on CPU', async t => {
  const { tts, signal } = fixture(t, ready, () => launchStandIn(gpuReady));
  const output: Buffer[] = [];
  await tts.stream('short prefix', signal, pcm => output.push(pcm));
  assert.deepEqual(Buffer.concat(output), Buffer.from([2, 0, 2, 0]));
  assert.equal(tts.device, 'CPU');
});

test('a GPU failure after streaming starts moves only the next request to CPU', async t => {
  const { tts, launch, signal } = fixture(t, ready, () => launchStandIn(gpuReady));
  const output: Buffer[] = [];
  const failed = tts.stream('partial', signal, pcm => output.push(pcm));
  const queued = tts.synthesize('次', signal);
  await assert.rejects(failed, /Speech worker stopped/);
  assert.deepEqual(Buffer.concat(output), Buffer.from([99, 0, 99, 0, 100, 0, 100, 0]));
  assert.deepEqual(await queued, Buffer.from([2, 0, 2, 0]));
  assert.equal(tts.device, 'CPU');
  assert.equal(launch.mock.callCount(), 1);
});

test('interrupting Vulkan or shutting down does not trigger a CPU retry', async t => {
  const gpu = t.mock.fn(() => launchStandIn(gpuReady));
  const { tts, launch, signal } = fixture(t, ready, gpu);
  for (const close of [false, true]) {
    await tts.ready(signal);
    assert.equal(tts.device, 'GPU');
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    gpu.mock.calls.at(-1)!.result!.stdout.once('data', () => started.resolve());
    const pending = tts.synthesize('wait', AbortSignal.any([signal, controller.signal]));
    await started.promise;
    if (close) tts.close();
    else controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(launch.mock.callCount(), 0);
  }
});

test('Irodori joins and cancellations do not wait for another guild’s synthesis', async t => {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout, killed: false,
    kill() { child.killed = true; stdout.end(); child.emit('close'); },
  });
  const launch = t.mock.fn(() => child as unknown as ReturnType<typeof launchStandIn>);
  const tts = new IrodoriTTS(process.cwd(), {}, undefined, launch);
  t.after(() => tts.close());
  const signal = AbortSignal.timeout(5000);
  const started = Promise.withResolvers<string>();
  stdin.on('data', line => started.resolve(JSON.parse(line).id));
  const speaking = tts.synthesize('合成中', signal);
  await setImmediate();
  const caller = new AbortController();
  const cancelled = assert.rejects(tts.ready(caller.signal), { name: 'AbortError' });
  let joined = false;
  const joining = tts.ready(signal).then(() => { joined = true; });
  caller.abort();
  await cancelled;
  assert.equal(child.killed, false);
  assert.equal(tts.device, undefined);
  stdout.write(JSON.stringify(ready) + '\n');
  const id = await started.promise;
  let warm = false;
  const later = tts.ready(signal).then(() => { warm = true; });
  await assert.rejects(tts.ready(AbortSignal.abort()), { name: 'AbortError' });
  await setImmediate();
  const beforeEnd = { joined, warm, device: tts.device };
  stdout.write(JSON.stringify({ type: 'chunk', id, seq: 0, pcm: 'YwA=' }) + '\n');
  stdout.write(JSON.stringify({ type: 'end', id, samples: 1, stop: 'complete' }) + '\n');
  await Promise.all([joining, later]);
  assert.equal((await speaking).length, 4);
  assert.deepEqual(beforeEnd, { joined: true, warm: true, device: 'CPU' });
  assert.equal(launch.mock.callCount(), 1);
  assert.equal(child.killed, false);
});

test('Irodori loads once, serializes concurrent callers, and restarts after close', async t => {
  const { tts, launch, signal } = fixture(t);
  assert.equal(launch.mock.callCount(), 0);
  await assert.rejects(tts.synthesize('あ'.repeat(101), signal), /Invalid speech text/);
  await assert.rejects(tts.synthesize('取消', AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(launch.mock.callCount(), 0);
  await Promise.all([tts.ready(signal), tts.ready(signal)]);
  const outputs = await Promise.all(['あ', 'い'].map(text => tts.synthesize(text, signal)));
  assert.deepEqual(outputs.map(buf => buf.readInt16LE()), [1, 2]);
  assert.equal(launch.mock.callCount(), 1);
  const queued = tts.synthesize('通話終了前の返事', signal);
  tts.close();
  await assert.rejects(queued, { name: 'AbortError' });
  assert.equal(launch.mock.callCount(), 1);
  await tts.ready(signal);
  assert.equal(launch.mock.callCount(), 2);
});

test('Irodori rejects incompatible startup, partial or malformed replies without disclosing text', async t => {
  const oldModel = fixture(t, { ...ready, model: { ...ready.model, name: 'irodori-tts-v5-pdd4' } });
  await assert.rejects(oldModel.tts.ready(oldModel.signal), /unavailable/);
  const mismatch = fixture(t, { ...ready, model: { ...ready.model, sample_rate: 24_000 } });
  await assert.rejects(mismatch.tts.ready(mismatch.signal), /unavailable/);
  const { tts, signal } = fixture(t);
  for (const text of ['crash', 'fail', 'broken', 'silent', 'odd', 'bad', 'stale', 'gap', 'short', 'cut']) {
    await assert.rejects(tts.synthesize(text, signal), error => !String(error).includes('private'));
  }
  assert.equal((await tts.synthesize('復帰', signal)).length, 4);
});
