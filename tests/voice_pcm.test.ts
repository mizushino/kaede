import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { bufferedPlaybackFrames, OUTPUT_FRAME, playbackFrames } from '../src/discord/voice/pcm.js';

function frame(left: number, right = left) {
  const pair = Buffer.alloc(4);
  pair.writeInt16LE(left);
  pair.writeInt16LE(right, 2);
  return Buffer.alloc(OUTPUT_FRAME, pair);
}

const quiet = frame(2, -1);
const speech = frame(1200);

test('playback keeps the last 60 ms before speech across network reads and preserves later pauses', async () => {
  const lead = [frame(3), frame(-4), frame(5)];
  const pause = Array(10).fill(quiet);
  const start = Buffer.concat([...pause, ...lead, speech]);
  async function* reply() {
    yield start.subarray(0, 80);
    yield start.subarray(80, start.length - 4);
    yield start.subarray(-4);
    yield Buffer.concat([...pause, speech]); // Next phrase in the same reply.
  }
  assert.deepEqual(await Array.fromAsync(playbackFrames(reply())), [...lead, speech, ...pause, speech]);
});

test('playback protects soft onsets in either channel, brief peaks and short lead-ins', async () => {
  const peak = frame(0);
  peak.writeInt16LE(-80, OUTPUT_FRAME - 2);
  for (const onset of [frame(8, 0), frame(0, -8), peak]) {
    const input = [quiet, quiet, onset, quiet, quiet, quiet, quiet, speech];
    assert.deepEqual(await Array.fromAsync(playbackFrames(Buffer.concat(input))), input);
  }
});

test('playback trims up to 300 ms and streams a padded final frame without losing the onset', async () => {
  const intro = Array(18).fill(quiet);
  const end = speech.subarray(0, 128);
  const input = Buffer.concat([...intro, end]);
  const tail = Buffer.alloc(OUTPUT_FRAME);
  end.copy(tail);
  assert.deepEqual(await Array.fromAsync(playbackFrames(input)), [quiet, quiet, quiet, tail]);
});

test('playback keeps inconclusive quiet audio and bounds lookahead even when synthesis is still open', async () => {
  const short = Array(7).fill(quiet);
  assert.deepEqual(await Array.fromAsync(playbackFrames(Buffer.concat(short))), short);
  const pause = Array(19).fill(quiet);
  let resumed = false;
  async function* reply() {
    yield Buffer.concat(pause);
    resumed = true;
    yield speech;
  }
  const frames = playbackFrames(reply());
  assert.deepEqual((await frames.next()).value, quiet);
  assert.equal(resumed, false);
  assert.deepEqual(await Array.fromAsync(frames), [...pause.slice(1), speech]);
});

test('playback starts as soon as the first sound arrives and cancels the underlying stream on exit', async () => {
  let closed = false;
  async function* reply() {
    try {
      yield Buffer.concat([...Array(12).fill(quiet), speech]);
      assert.fail('read beyond the first audible frame');
    } finally {
      closed = true;
    }
  }
  const frames = playbackFrames(reply());
  for (const expected of [quiet, quiet, quiet, speech]) assert.deepEqual((await frames.next()).value, expected);
  await frames.return();
  assert.equal(closed, true);
});

test('streaming builds a reserve after trimming and releases it as soon as 240 ms is available', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const more = Promise.withResolvers<void>();
  const tail = Promise.withResolvers<void>();
  const data = Array.from({ length: 13 }, (_, n) => frame(200 + n));
  async function* source() {
    yield Buffer.concat([...Array(12).fill(quiet), ...data.slice(0, 8)]);
    await more.promise;
    yield data[8];
    await tail.promise;
    yield Buffer.concat(data.slice(9));
  }
  const stream = bufferedPlaybackFrames(source(), new AbortController().signal);
  let started = false;
  const first = stream.next().then(result => { started = true; return result.value; });
  await setImmediate();
  assert.equal(started, false);
  more.resolve();
  await setImmediate();
  assert.equal(started, true);
  assert.deepEqual(await first, quiet);
  tail.resolve();
  assert.deepEqual(await Array.fromAsync(stream), [quiet, quiet, ...data]);
});

test('the startup deadline starts with real audio and preserves the pending read exactly once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const begin = Promise.withResolvers<void>(), rest = Promise.withResolvers<void>();
  async function* source() {
    await begin.promise;
    yield speech;
    await rest.promise;
    yield Buffer.concat([frame(42), frame(43)]);
  }
  const stream = bufferedPlaybackFrames(source(), new AbortController().signal);
  let started = false;
  const first = stream.next().then(result => { started = true; return result.value; });
  await setImmediate();
  t.mock.timers.tick(500);
  begin.resolve();
  await setImmediate();
  t.mock.timers.tick(159);
  await setImmediate();
  assert.equal(started, false);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(started, true);
  assert.deepEqual(await first, speech);
  rest.resolve();
  assert.deepEqual(await Array.fromAsync(stream), [frame(42), frame(43)]);
});

test('short completed streams start without a timer delay and buffering errors propagate', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  async function* source(fail: boolean) {
    yield speech;
    if (fail) throw new Error('synthesis failed');
  }
  const signal = new AbortController().signal;
  assert.deepEqual(await Array.fromAsync(bufferedPlaybackFrames(source(false), signal)), [speech]);
  await assert.rejects(bufferedPlaybackFrames(source(true), signal).next(), /synthesis failed/);
});

test('after an underrun the next isolated frame waits for a short refill, then normal playback resumes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tail = Promise.withResolvers<void>();
  async function* source() {
    yield Buffer.concat(Array(12).fill(speech));
    yield frame(100);
    await tail.promise;
    yield frame(101);
  }
  let starved = true;
  const stream = bufferedPlaybackFrames(source(), new AbortController().signal, () => starved);
  for (let i = 0; i < 12; ++i) assert.deepEqual((await stream.next()).value, speech);
  let resumed = false;
  const next = stream.next().then(result => { resumed = true; return result.value; });
  await setImmediate();
  t.mock.timers.tick(79);
  await setImmediate();
  assert.equal(resumed, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await next, frame(100));
  starved = false;
  tail.resolve();
  assert.deepEqual(await Array.fromAsync(stream), [frame(101)]);
});

test('interrupting playback during startup drops the reserve without waiting for a stalled source', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tail = Promise.withResolvers<void>();
  const controller = new AbortController();
  let closed = false;
  async function* source() {
    try {
      yield speech;
      await tail.promise;
      yield speech;
    } finally { closed = true; }
  }
  const stream = bufferedPlaybackFrames(source(), controller.signal);
  const next = stream.next();
  await setImmediate();
  controller.abort();
  await assert.rejects(next, { name: 'AbortError' });
  tail.resolve();
  await setImmediate();
  assert.equal(closed, true);
});
