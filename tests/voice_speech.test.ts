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
function fixture(t: TestContext) {
  const launch = t.mock.fn(() => spawn(process.execPath, ['-e', `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    lines.on('line', line => {
      const { op, data } = JSON.parse(line);
      if (data === 'crash') process.exit(1);
      if (data === 'wait') return;
      if (data === 'fail') return console.log('null');
      if (op === 'ready') return console.log('"ready"');
      if (op === 'asr') return console.log(JSON.stringify(Buffer.from(data, 'base64').toString()));
      console.log(JSON.stringify(Buffer.from(data).toString('base64')));
    });
  `], { stdio: ['pipe', 'pipe', 'ignore'] }));
  const speech = new LocalSpeech(launch);
  t.after(() => speech.close());
  return { launch, speech, signal: AbortSignal.timeout(5000) };
}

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
