import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { LocalSpeech } from '../src/discord/voice/speech.js';

test('VoiceDesign sends a Japanese description without a named speaker', {
  skip: process.platform !== 'linux',
}, () => {
  execFileSync('/usr/bin/python3', ['-I', '-S', '-B', 'tests/fixtures/voice_design.py']);
});

// Test the production pipe and cancellation logic without downloading model weights.
function fixture(t: TestContext, streaming = true) {
  const launch = t.mock.fn(() => spawn(process.execPath, ['-e', `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    const streams = new Map();
    lines.on('line', line => {
      const { op, data, id } = JSON.parse(line);
      if (data === 'crash') process.exit(1);
      if (data === 'wait') return;
      if (data === 'fail') return console.log('null');
      if (op === 'ready') return console.log('"ready"');
      if (op === 'asr_stream_ready') return console.log(${streaming} ? '"ready"' : '"unavailable"');
      if (op === 'asr_cancel') {
        streams.delete(id);
        return console.log('"ok"');
      }
      if (op === 'asr_finish') {
        const result = streams.get(id);
        streams.delete(id);
        return console.log(JSON.stringify(result ?? null));
      }
      if (op === 'asr_push' || op === 'asr_preview') {
        const text = Buffer.from(data, 'base64').toString();
        if (text === 'fail') return console.log('null');
        streams.set(id, (streams.get(id) ?? '') + text);
        return console.log('"ok"');
      }
      if (op === 'asr') return console.log(JSON.stringify(Buffer.from(data, 'base64').toString()));
      console.log(JSON.stringify(Buffer.from(data).toString('base64')));
    });
  `], { stdio: ['pipe', 'pipe', 'ignore'] }));
  const speech = new LocalSpeech(launch);
  t.after(() => speech.close());
  return { launch, speech, signal: AbortSignal.timeout(5000) };
}

test('streamed speakers stay isolated through resumed speech, a failed push and cancellation', async t => {
  const { speech, signal, launch } = fixture(t);
  await speech.ready(signal);
  const controller = new AbortController();
  const left = speech.startRecognition(controller.signal)!;
  const active = speech.startRecognition(signal)!;
  const failed = speech.startRecognition(signal)!;
  left.push(Buffer.from('退出'));
  await Promise.resolve();
  controller.abort();
  active.push(Buffer.from('途中'), true);
  failed.push(Buffer.from('fail'));
  failed.push(Buffer.from('欠落'));
  active.push(Buffer.from('から'));
  active.push(Buffer.alloc(0), true);
  assert.equal(await failed.finish(), undefined);
  assert.equal(await left.finish(), undefined);
  assert.equal(await active.finish(), '途中から');
  assert.equal(launch.mock.callCount(), 1);
});

test('missing streaming graph, backpressure and worker restart allow full-clip fallback', async t => {
  const offline = fixture(t, false);
  await offline.speech.ready(offline.signal);
  assert.equal(offline.speech.startRecognition(offline.signal), undefined);
  assert.equal(await offline.speech.transcribe(Buffer.from('一括'), offline.signal), '一括');
  const { speech, signal, launch } = fixture(t);
  await speech.ready(signal);
  const busy = speech.startRecognition(signal)!;
  for (let i = 0; i < 10; i++) busy.push(Buffer.from('あ'));
  assert.equal(await busy.finish(), undefined);
  const stale = speech.startRecognition(signal)!;
  stale.push(Buffer.from('冒頭'));
  await speech.transcribe(Buffer.from('待機'), signal);
  speech.close();
  await speech.ready(signal);
  stale.push(Buffer.from('末尾'));
  assert.equal(await stale.finish(), undefined);
  assert.equal(await speech.transcribe(Buffer.from('全文'), signal), '全文');
  assert.equal(launch.mock.callCount(), 2);
});

test('speech worker serializes large concurrent requests, can stop and reinitialize', async t => {
  const { speech, signal, launch } = fixture(t);
  await speech.ready(signal);
  const payload = 'あいうえ'.repeat(20_000);
  const [result, pcm] = await Promise.all([
    speech.transcribe(Buffer.from('大きな発話'.repeat(20_000)), signal),
    speech.synthesize(payload, signal),
  ]);
  assert.equal(result, '大きな発話'.repeat(20_000));
  assert.equal(pcm.toString(), payload);
  assert.equal(launch.mock.callCount(), 1);
  speech.close();
  await speech.ready(signal);
  assert.equal(launch.mock.callCount(), 2);
});

test('aborted, malformed and crashed worker requests cannot poison the next conversation', async t => {
  const { speech, signal, launch } = fixture(t);
  await speech.ready(signal);
  const controller = new AbortController();
  const pending = speech.synthesize('wait', controller.signal);
  const next = speech.transcribe(Buffer.from('次の発話'), signal);
  await Promise.resolve();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(await next, '次の発話');
  assert.equal(launch.mock.callCount(), 2);
  await assert.rejects(speech.synthesize('fail', signal), /inference failed/);
  await assert.rejects(speech.synthesize('crash', signal), /stopped/);
  await assert.rejects(speech.synthesize('123', signal), /Invalid speech output/);
  await speech.ready(signal);
});
