import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { OUTPUT_FRAME } from '../src/discord/voice/pcm.js';
import { LocalASR, streamReply, type Synthesis } from '../src/discord/voice/speech.js';
import type { launchWorker } from '../src/discord/voice/worker.js';

// Keep the real JSON pipe and queue, with control over when a probe replies.
function startupFixture(t: TestContext) {
  const requests: string[] = [];
  const config = { hold: '', streaming: true };
  const launch = t.mock.fn(() => {
    const stdin = new PassThrough(), stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin, stdout, killed: false,
      kill() {
        child.killed = true;
        stdout.end();
        child.emit('close');
      },
    });
    stdin.on('data', line => {
      const { op, data } = JSON.parse(line);
      requests.push(op);
      if (op === config.hold) return;
      const responses: Record<string, string> = {
        ready: 'ready', asr_stream_ready: config.streaming ? 'ready' : 'unavailable',
        asr_push: 'ok', asr_finish: '継続中', asr: Buffer.from(data ?? '', 'base64').toString(),
      };
      stdout.write(JSON.stringify(responses[op]) + '\n');
    });
    return child as unknown as ReturnType<typeof launchWorker>;
  });
  const speech = new LocalASR(launch);
  t.after(() => speech.close());
  return { launch, speech, config, requests, signal: AbortSignal.timeout(5000) };
}

test('a later guild joining and leaving does not probe or stop the active ASR worker', async t => {
  const { speech, signal, launch, config, requests } = startupFixture(t);
  await speech.ready(signal);
  const active = speech.startRecognition(signal)!;
  active.push(Buffer.from('継続中'));
  await setImmediate();
  config.hold = 'ready';
  const other = new AbortController();
  const joining = speech.ready(other.signal);
  await setImmediate();
  other.abort();
  await joining;
  assert.equal(launch.mock.calls[0].result!.killed, false);
  assert.deepEqual(requests, ['ready', 'asr_stream_ready', 'asr_push']);
  assert.equal(await active.finish(), '継続中');
  assert.equal(launch.mock.callCount(), 1);
});

test('cancelling one join during ASR startup releases only its own wait', async t => {
  const { speech, signal, launch, config, requests } = startupFixture(t);
  const caller = new AbortController();
  config.hold = 'asr_stream_ready';
  const first = assert.rejects(speech.ready(caller.signal), { name: 'AbortError' });
  await setImmediate();
  const second = speech.ready(signal);
  caller.abort();
  await first;
  const child = launch.mock.calls[0].result!;
  assert.equal(child.killed, false);
  assert.equal(speech.startRecognition(signal), undefined);
  child.stdout.push(Buffer.from('"ready"\n'));
  await second;
  assert.deepEqual(requests, ['ready', 'asr_stream_ready']);
  assert.ok(speech.startRecognition(signal));
});

test('ASR shutdown cancels pending joins and replacement workers negotiate streaming anew', async t => {
  const { speech, signal, launch, config } = startupFixture(t);
  config.hold = 'asr_stream_ready';
  const opening = assert.rejects(speech.ready(signal), { name: 'AbortError' });
  await setImmediate();
  const queued = assert.rejects(speech.ready(signal), { name: 'AbortError' });
  speech.close();
  await Promise.all([opening, queued]);
  assert.equal(launch.mock.calls[0].result!.killed, true);
  assert.equal(launch.mock.callCount(), 1);
  config.hold = '';
  await speech.ready(signal);
  assert.ok(speech.startRecognition(signal));
  launch.mock.calls[1].result!.emit('close');
  config.streaming = false;
  assert.equal(await speech.transcribe(Buffer.from('復旧'), signal), '復旧');
  assert.equal(speech.startRecognition(signal), undefined);
  assert.equal(launch.mock.callCount(), 3);
});

// Test the production pipe and cancellation logic without downloading model weights.
function fixture(t: TestContext, streaming = true) {
  const launch = t.mock.fn(() => spawn(process.execPath, ['-e', `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    const streams = new Map();
    let cancelled = 0;
    lines.on('line', line => {
      const { op, data, id } = JSON.parse(line);
      if (op === 'ready') return console.log('"ready"');
      if (op === 'asr_stream_ready') return console.log(${streaming} ? '"ready"' : '"unavailable"');
      if (op === 'asr_cancel') {
        if (streams.delete(id)) cancelled++;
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
        return console.log(JSON.stringify(op === 'asr_preview' ? streams.get(id).trim().slice(0, 1000) :
          'partial:' + streams.get(id)));
      }
      if (op === 'asr') {
        const text = Buffer.from(data, 'base64').toString();
        if (text === 'cancelled') return console.log(JSON.stringify(String(cancelled)));
        if (text === 'crash') process.exit(1);
        if (text === 'malformed') return console.log('{}');
        if (text === 'wait') return;
        if (text === 'fail') return console.log('null');
        return console.log(JSON.stringify(text));
      }
      process.exit(1);
    });
  `], { stdio: ['pipe', 'pipe', 'ignore'] }));
  const speech = new LocalASR(launch);
  t.after(() => speech.close());
  return { launch, speech, signal: AbortSignal.timeout(5000) };
}

test('only newly completed live sentences are offered, never a pause preview or a cancelled stream', async t => {
  const { speech, signal } = fixture(t);
  await speech.ready(signal);
  const prefixes: string[] = [];
  const input = speech.startRecognition(signal, prefix => prefixes.push(prefix))!;
  const flush = () => speech.transcribe(Buffer.from('sync'), signal);
  input.push(Buffer.from('明日の予定を'));
  input.push(Buffer.from('教えて。やっ'));
  input.push(Buffer.from('ぱり'));
  input.push(Buffer.from('今日は？続き！ま'));
  await flush();
  assert.deepEqual(prefixes, ['明日の予定を教えて。', '明日の予定を教えて。やっぱり今日は？続き！']);
  input.push(Buffer.from('たね。'), true);
  await flush();
  assert.equal(await input.finish(), '明日の予定を教えて。やっぱり今日は？続き！またね。');
  const cancelled = speech.startRecognition(signal, prefix => prefixes.push(prefix))!;
  cancelled.push(Buffer.from('取消。'));
  cancelled.cancel();
  await flush();
  assert.equal(prefixes.length, 2);
});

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

test('a failed offline inference preserves other speakers and completed previews', async t => {
  const { speech, signal, launch } = fixture(t);
  await speech.ready(signal);
  const preview = speech.startRecognition(signal)!;
  const active = speech.startRecognition(signal)!;
  preview.push(Buffer.from('先に完了'), true);
  active.push(Buffer.from('まだ'));
  await assert.rejects(speech.transcribe(Buffer.from('fail'), signal), /inference failed/);
  assert.equal(await preview.finish(), '先に完了');
  active.push(Buffer.from('継続中'));
  assert.equal(await active.finish(), 'まだ継続中');
  assert.equal(await speech.transcribe(Buffer.from('次の発話'), signal), '次の発話');
  assert.equal(launch.mock.callCount(), 1);
  assert.equal(launch.mock.calls[0].result!.killed, false);
});

test('finished and pending previews bypass later work for another speaker', async t => {
  const { speech, signal } = fixture(t);
  await speech.ready(signal);
  const ready = speech.startRecognition(signal)!;
  ready.push(Buffer.from('先に完了'), true);
  await speech.transcribe(Buffer.from('同期'), signal);
  const pending = speech.startRecognition(signal)!;
  pending.push(Buffer.from('計算中'), true);
  // This request occupies the worker until aborted. A second round trip
  // for either finish would leave it stuck behind the other speaker.
  const controller = new AbortController();
  const blocked = assert.rejects(speech.transcribe(Buffer.from('wait'), controller.signal), { name: 'AbortError' });
  try {
    assert.equal(await pending.finish(), '計算中');
    assert.equal(await ready.finish(), '先に完了');
  } finally {
    controller.abort();
    await blocked;
  }
});

test('a confirmed preview can contain empty text and releases its worker state exactly once', async t => {
  const { speech, signal } = fixture(t);
  await speech.ready(signal);
  for (const text of [' ', 'ok']) {
    const stream = speech.startRecognition(signal)!;
    stream.push(Buffer.from(text), true);
    assert.equal(await stream.finish(), text.trim());
    assert.equal(await stream.finish(), undefined);
    stream.cancel();
  }
  assert.equal(await speech.transcribe(Buffer.from('cancelled'), signal), '2');
});

test('resumed speech invalidates a preview even when the previous result arrives late', async t => {
  const { speech, signal } = fixture(t);
  await speech.ready(signal);
  for (const completed of [true, false]) {
    const stream = speech.startRecognition(signal)!;
    stream.push(Buffer.from('前半'), true);
    if (completed) await speech.transcribe(Buffer.from('同期'), signal);
    stream.push(Buffer.from('後半'));
    assert.equal(await stream.finish(), '前半後半');
  }
});

test('failed, cancelled and stale previews never release a transcript', async t => {
  const { speech, signal, launch } = fixture(t);
  await speech.ready(signal);
  const failed = speech.startRecognition(signal)!;
  failed.push(Buffer.from('fail'), true);
  assert.equal(await failed.finish(), undefined);
  const controller = new AbortController();
  const left = speech.startRecognition(controller.signal)!;
  left.push(Buffer.from('退出'), true);
  const finishing = left.finish();
  await Promise.resolve();
  controller.abort();
  assert.equal(await finishing, undefined);
  const stale = speech.startRecognition(signal)!;
  stale.push(Buffer.from('前の通話'), true);
  await speech.transcribe(Buffer.from('同期'), signal);
  assert.equal(launch.mock.callCount(), 1);
  speech.close();
  await speech.ready(signal);
  assert.equal(await stale.finish(), undefined);
  assert.equal(await speech.transcribe(Buffer.from('新しい通話'), signal), '新しい通話');
  assert.equal(launch.mock.callCount(), 2);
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
  const [result, other] = await Promise.all([
    speech.transcribe(Buffer.from('大きな発話'.repeat(20_000)), signal),
    speech.transcribe(Buffer.from(payload), signal),
  ]);
  assert.equal(result, '大きな発話'.repeat(20_000));
  assert.equal(other, payload);
  assert.equal(launch.mock.callCount(), 1);
  speech.close();
  await speech.ready(signal);
  assert.equal(launch.mock.callCount(), 2);
});

test('aborted, malformed and crashed worker requests cannot poison the next conversation', async t => {
  const { speech, signal, launch } = fixture(t);
  await speech.ready(signal);
  const controller = new AbortController();
  const pending = speech.transcribe(Buffer.from('wait'), controller.signal);
  const next = speech.transcribe(Buffer.from('次の発話'), signal);
  await Promise.resolve();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(await next, '次の発話');
  assert.equal(launch.mock.callCount(), 2);
  await assert.rejects(speech.transcribe(Buffer.from('fail'), signal), /inference failed/);
  await assert.rejects(speech.transcribe(Buffer.from('malformed'), signal), /Invalid speech worker response/);
  await speech.ready(signal);
  assert.equal(launch.mock.callCount(), 3);
  await assert.rejects(speech.transcribe(Buffer.from('crash'), signal), /stopped/);
  await speech.ready(signal);
});

test('streamReply forwards tiny reads completing a frame before the next read or EOF', async () => {
  // The player already holds most of frame 12, possibly from the previous phrase.
  const prefix = Buffer.alloc(12 * OUTPUT_FRAME - 8, 1);
  const a = Buffer.alloc(4, 2), b = Buffer.alloc(4, 3), tail = Buffer.alloc(16, 4);
  for (const phrases of [['single'], ['first', 'second']]) {
    const finish = Promise.withResolvers<void>();
    const tts: Synthesis = {
      async synthesize() { throw new Error('Expected streaming synthesis'); },
      async stream(text, _signal, emit) {
        if (text !== 'second') emit(prefix);
        if (text === 'first') return;
        emit(a);
        emit(b);
        await finish.promise;
        emit(tail);
      },
    };
    const received: Buffer[] = [];
    const reading = (async () => {
      for await (const chunk of streamReply(tts, phrases, new AbortController().signal)) received.push(chunk);
    })();
    try {
      await setImmediate();
      assert.equal(Buffer.concat(received).length, 12 * OUTPUT_FRAME, phrases.join(' '));
    } finally {
      finish.resolve();
      await reading;
    }
    assert.deepEqual(Buffer.concat(received), Buffer.concat([prefix, a, b, tail]));
  }
});
