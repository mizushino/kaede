import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { IrodoriTTS } from '../src/discord/voice/irodori_tts.js';
import { createSpeech } from '../src/discord/voice/speech.js';

const ready = { type: 'ready', protocol: 4, model: { name: 'irodori-tts-v5-pdd4', sample_rate: 48_000 } };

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
assert sys.argv[2].endswith("/irodori/Irodori-TTS-1.3B-PDD-4step-v5-Q8_0.gguf")
assert sys.argv[3:] == ["--codec-decoder", "w768-48k"]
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
    assert.equal(speech.forVoice, undefined);
    await speech.ready(signal);
    const stream = speech.startRecognition!(signal)!;
    const controller = new AbortController();
    const pending = speech.synthesize('wait', controller.signal);
    stream.push(Buffer.from([1, 0]));
    assert.equal(await stream.finish(), '聞こえます');
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    const output = await speech.synthesize('[shy] <soft>こんにちは。</soft>', signal);
    assert.deepEqual(Array.from({ length: output.length / 2 }, (_, i) => output.readInt16LE(i * 2)),
      [-32768, -32768, 32767, 32767, -3, -3]);
    assert.equal(fetch.mock.callCount(), 0);
  });

function fixture(t: TestContext, greeting = ready) {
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
  const tts = new IrodoriTTS(process.cwd(), launch);
  t.after(() => tts.close());
  return { launch, tts, signal: AbortSignal.timeout(10_000) };
}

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
  const mismatch = fixture(t, { ...ready, model: { ...ready.model, sample_rate: 24_000 } });
  await assert.rejects(mismatch.tts.ready(mismatch.signal), /unavailable/);
  const { tts, signal } = fixture(t);
  for (const text of ['crash', 'fail', 'broken', 'silent', 'odd', 'bad', 'stale', 'gap', 'short', 'cut']) {
    await assert.rejects(tts.synthesize(text, signal), error => !String(error).includes('private'));
  }
  assert.equal((await tts.synthesize('復帰', signal)).length, 4);
});
