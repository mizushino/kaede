import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AudioPlayerStatus, getVoiceConnection, NetworkingStatusCode, VoiceConnectionStatus, type Networking } from '@discordjs/voice';
import type { VoiceChannel } from 'discord.js';
import OpusScript from 'opusscript';
import { logger } from '../src/core/logger.js';
import { OpusCodec } from '../src/discord/voice/opus.js';
import type { Recognition } from '../src/discord/voice/speech.js';
import { connectVoice } from '../src/discord/voice/transport.js';
import { mockRefreshableTimers } from './fixtures/voice_timers.js';

const pcm = Buffer.alloc(960 * 4);
for (let n = 0; n < 960; n++) {
  const value = Math.round(12000 * Math.sin(n * Math.PI / 48));
  pcm.writeInt16LE(value, 4 * n);
  pcm.writeInt16LE(value, 4 * n + 2);
}
const encoder = new OpusScript(48_000, 2);
const tone = encoder.encode(pcm, 960);
encoder.delete();
const silence = Buffer.from([0xf8, 0xff, 0xfe]);

test('Opus keeps simultaneous speakers and playback independent across 120 ms packets', t => {
  const playback = new OpusCodec(48_000, 2);
  t.after(() => playback.delete());
  const speakers = Array.from({ length: 8 }, () => {
    const decoder = new OpusCodec(16_000, 2);
    t.after(() => decoder.delete());
    return decoder;
  });
  // Six 20 ms silence frames in one constant-bitrate Opus packet.
  const longest = Buffer.concat([Buffer.from([0xfb, 6]), ...Array(6).fill(silence.subarray(1))]);
  for (const decoder of speakers) {
    assert.equal(decoder.decode(longest).length, 6 * 320 * 4);
  }
  const packet = playback.encode(pcm, 960);
  assert.deepEqual(packet, tone);
  const expected = speakers[0].decode(packet);
  assert.ok(expected.some(byte => byte !== 0));
  for (const decoder of speakers.slice(1)) assert.deepEqual(decoder.decode(packet), expected);
});

// Use the actual library for the receiver, Opus streams, and player, but no Discord gateway or UDP.
function fixture(t: TestContext, volume?: () => number, startRecognition?: (id: string) => Recognition,
  hooks: Partial<Parameters<typeof connectVoice>[1]> = {}) {
  const outgoing: Buffer[] = [], incoming: [string, Buffer, Recognition | undefined, number][] = [];
  const sendPacket = t.mock.fn(), input = t.mock.fn();
  const blocked = new Set(['bot']);
  const disconnected = t.mock.fn(), error = t.mock.fn();
  const channel = {
    id: 'channel', guild: { id: 'guild', voiceAdapterCreator: () => ({ sendPayload: () => true, destroy() {} }) },
  } as unknown as VoiceChannel;
  const voice = connectVoice(channel, {
    participants: () => ['speaker', 'other', 'bot'],
    input, volume, startRecognition, disconnected, error,
    allowed: id => !blocked.has(id), utterance: (...args) => incoming.push(args),
    ...hooks,
  });
  t.after(() => voice.destroy());
  const connection = getVoiceConnection('guild')!;
  const initial = connection.state;
  assert.equal(initial.status, VoiceConnectionStatus.Signalling);
  const online = () => {
    const networking = Object.assign(new EventEmitter(), {
      state: { code: NetworkingStatusCode.Ready, ws: Object.assign(new EventEmitter(), { sendPacket }), udp: new EventEmitter() },
      destroy() {}, setSpeaking() {}, dispatchAudio() {},
      prepareAudioPacket(packet: Buffer) { outgoing.push(packet); },
    }) as unknown as Networking;
    connection.state = { ...initial, status: VoiceConnectionStatus.Ready, networking };
  };
  function start(userId: string) {
    connection.receiver.speaking.emit('start', userId);
    return connection.receiver.subscriptions.get(userId);
  }
  return { voice, connection, initial, start, online, incoming, outgoing, blocked, disconnected, error, sendPacket, input };
}

test('voice requests only enabled audio sources, including mappings learned before ready', t => {
  const { voice, connection, online, blocked, sendPacket, input } = fixture(t);
  const map = connection.receiver.ssrcMap;
  blocked.add('speaker');
  map.update({ userId: 'speaker', audioSSRC: 10 });
  map.update({ userId: 'bot', audioSSRC: 20 });
  online();
  blocked.delete('speaker');
  voice.resumeListening();
  assert.deepEqual(input.mock.calls[0].arguments, ['speaker', 'source']);
  assert.deepEqual(sendPacket.mock.calls[0].arguments, [{ op: 15, d: { any: 0, 10: 100 } }]);
  map.update({ userId: 'speaker', audioSSRC: 10 });
  assert.equal(sendPacket.mock.callCount(), 1);
  map.update({ userId: 'other', audioSSRC: 30 });
  assert.deepEqual(sendPacket.mock.calls[1].arguments, [{ op: 15, d: { any: 0, 10: 100, 30: 100 } }]);
  blocked.add('speaker');
  voice.stopUser('speaker');
  assert.deepEqual(sendPacket.mock.calls[2].arguments, [{ op: 15, d: { any: 0, 30: 100 } }]);
  map.delete('other');
  assert.deepEqual(sendPacket.mock.calls[3].arguments, [{ op: 15, d: { any: 0 } }]);
});

test('a newly eligible speaker uses the latest SSRC across reconnects and source removal', async t => {
  const { voice, connection, initial, online, blocked, sendPacket, start, input, incoming } = fixture(t);
  const map = connection.receiver.ssrcMap;
  blocked.add('other');
  online();
  map.update({ userId: 'speaker', audioSSRC: 10 });
  map.update({ userId: 'other', audioSSRC: 20 });
  map.update({ userId: 'other', audioSSRC: 21 });
  assert.equal(start('other'), undefined);
  assert.equal(sendPacket.mock.callCount(), 1);
  assert.deepEqual(input.mock.calls.map(c => c.arguments), [['speaker', 'source']]);

  blocked.delete('other');
  voice.resumeListening();
  const both = { op: 15, d: { any: 0, 10: 100, 21: 100 } };
  assert.deepEqual(sendPacket.mock.calls[1].arguments, [both]);
  assert.deepEqual(input.mock.calls.at(-1)!.arguments, ['other', 'source']);
  connection.state = initial;
  online();
  assert.deepEqual(sendPacket.mock.calls[2].arguments, [both]);
  const speakers = [start('speaker')!, start('other')!];
  for (const packet of [...Array(12).fill(tone), ...Array(40).fill(silence)]) {
    for (const stream of speakers) stream.push(packet);
  }
  await setImmediate();
  assert.deepEqual(incoming.map(([id]) => id).sort(), ['other', 'speaker']);
  map.delete(21);
  voice.resumeListening();
  assert.deepEqual(sendPacket.mock.calls[3].arguments, [{ op: 15, d: { any: 0, 10: 100 } }]);
  assert.equal(sendPacket.mock.callCount(), 4);
});

test('an old SSRC deletion leaves its successor active and reuse by a bot removes it from the filter', t => {
  const { connection, online, sendPacket, start } = fixture(t);
  const map = connection.receiver.ssrcMap;
  online();
  map.update({ userId: 'speaker', audioSSRC: 10 });
  map.update({ userId: 'speaker', audioSSRC: 11 });
  map.delete(10);
  assert.equal(sendPacket.mock.callCount(), 2);
  assert.deepEqual(sendPacket.mock.calls[1].arguments, [{ op: 15, d: { any: 0, 11: 100 } }]);
  map.update({ userId: 'bot', audioSSRC: 11 });
  assert.equal(sendPacket.mock.callCount(), 3);
  assert.deepEqual(sendPacket.mock.calls[2].arguments, [{ op: 15, d: { any: 0 } }]);
  assert.equal(start('bot'), undefined);
});

test('voice picks up an ongoing utterance when the speaker becomes eligible', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { voice, online, connection, blocked, incoming } = fixture(t);
  const { speaking, subscriptions } = connection.receiver;
  online();
  blocked.add('speaker');
  speaking.onPacket('bot');
  speaking.onPacket('speaker');
  blocked.delete('speaker');
  // The speaking map emits no second start until packets stop for 100 ms.
  speaking.onPacket('speaker');
  assert.equal(subscriptions.size, 0);
  voice.resumeListening();
  assert.equal(subscriptions.has('bot'), false);
  const stream = subscriptions.get('speaker');
  assert.ok(stream);
  for (let n = 0; n < 12; n++) stream.push(tone);
  await setImmediate();
  t.mock.timers.tick(299);
  assert.equal(incoming.length, 0);
  t.mock.timers.tick(1);
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0][0], 'speaker');
});

test('voice recognizes a new speaker during playback and cancelling output keeps the mic open', async t => {
  const stream = recognition(t);
  const { voice, online, connection, incoming } = fixture(t, undefined, () => stream);
  const { speaking, subscriptions } = connection.receiver;
  online();
  assert.equal(connection.state.status, VoiceConnectionStatus.Ready);
  const player = connection.state.subscription!.player;
  const abort = new AbortController();
  const started = t.mock.fn();
  const playing = voice.play(Buffer.alloc(48_000 * 4, pcm), abort.signal, started);
  try {
    await setImmediate();
    speaking.onPacket('bot');
    assert.equal(subscriptions.has('bot'), false);
    speaking.onPacket('speaker');
    const mic = subscriptions.get('speaker');
    assert.ok(mic);
    for (let n = 0; n < 12; n++) mic.push(tone);
    for (let n = 0; n < 40; n++) mic.push(silence);
    await setImmediate();
    assert.equal(player.state.status, AudioPlayerStatus.Playing);
    assert.equal(started.mock.callCount(), 1);
    assert.equal(incoming.length, 1);
    assert.equal(incoming[0][0], 'speaker');
    assert.equal(incoming[0][2], stream);
    assert.ok(stream.audio().length >= 12 * 640);
  } finally {
    abort.abort();
    await assert.rejects(playing, { name: 'AbortError' });
  }
  assert.equal(player.state.status, AudioPlayerStatus.Idle);
  assert.equal(subscriptions.get('speaker')?.destroyed, false);
  assert.equal(stream.cancel.mock.callCount(), 0);
  await voice.play(pcm, new AbortController().signal);
  assert.equal(started.mock.callCount(), 1);
});

test('voice keeps one recognition stream for speech spanning the start and end of playback', async t => {
  const stream = recognition(t), open = t.mock.fn(() => stream);
  const { voice, online, start, incoming } = fixture(t, undefined, open);
  online();
  const mic = start('speaker')!;
  for (let n = 0; n < 8; n++) mic.push(tone);
  await setImmediate();
  const playing = voice.play(pcm, new AbortController().signal);
  await setImmediate();
  for (let n = 0; n < 8; n++) mic.push(tone);
  await playing;
  for (let n = 0; n < 8; n++) mic.push(tone);
  assert.equal(stream.audio().length, 24 * 640);
  for (let n = 0; n < 40; n++) mic.push(silence);
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0][2], stream);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(stream.cancel.mock.callCount(), 0);
});

test('voice resubscribes a continuous speaker when the connection recovers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { voice, online, initial, connection } = fixture(t);
  const { speaking, subscriptions } = connection.receiver;
  online();
  speaking.onPacket('speaker');
  const previous = subscriptions.get('speaker');
  assert.ok(previous);
  connection.state = initial;
  await setImmediate();
  assert.ok(previous.destroyed);
  speaking.onPacket('speaker');
  assert.equal(subscriptions.has('speaker'), false);
  online();
  const resumed = subscriptions.get('speaker');
  assert.ok(resumed && !resumed.destroyed);
  // Finish pending stream closes before the next test installs its own timers.
  voice.destroy();
  await setImmediate();
});

test('voice decodes per speaker into 16 kHz mono, segments on inactivity and drops revoked or silent users', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { voice, connection, online, start, incoming, blocked } = fixture(t);
  assert.equal(connection.joinConfig.selfDeaf, false);
  assert.equal(Reflect.get(connection.joinConfig, 'daveEncryption'), true);
  online();
  assert.equal(start('bot'), undefined);
  const user = start('speaker')!;
  const stopped = start('stopped')!, revoked = start('revoked')!, quiet = start('quiet')!;
  for (let n = 0; n < 12; n++) {
    for (const stream of [user, stopped, revoked]) stream.push(tone);
    quiet.push(silence);
  }
  await setImmediate();
  voice.stopUser('stopped');
  blocked.add('revoked');
  t.mock.timers.tick(299);
  assert.equal(incoming.length, 0);
  assert.equal(start('speaker'), user);
  user.push(tone);
  t.mock.timers.tick(300);
  await setImmediate();
  assert.equal(incoming.length, 1);
  const [name, samples] = incoming[0];
  assert.equal(name, 'speaker');
  assert.equal(samples.length, 13 * 320 * 2);
  assert.ok(samples.some(byte => byte !== 0));
  assert.equal(connection.receiver.subscriptions.size, 0);
});

function recognition(t: TestContext) {
  const chunks: Buffer[] = [], previews: number[] = [];
  const audio = () => Buffer.concat(chunks);
  return {
    audio, previews, cancel: t.mock.fn(), finish: t.mock.fn(async () => ''),
    push(data: Buffer, preview?: boolean) {
      chunks.push(data);
      if (preview) previews.push(audio().length / 640); // Number of 20 ms mono frames.
    },
  };
}

test('streaming ASR keeps 200 ms of pre-roll and previews a packet gap before committing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stream = recognition(t), open = t.mock.fn(() => stream);
  const { online, start, incoming } = fixture(t, undefined, open);
  online();
  const user = start('speaker')!;
  await setImmediate();
  for (let n = 0; n < 15; n++) user.push(silence);
  for (let n = 0; n < 4; n++) user.push(tone);
  assert.equal(open.mock.callCount(), 0);
  user.push(tone);
  assert.deepEqual(open.mock.calls[0].arguments, ['speaker']);
  assert.equal(stream.audio().length, 15 * 640);
  user.push(tone);
  t.mock.timers.tick(119);
  assert.deepEqual(stream.previews, []);
  t.mock.timers.tick(1);
  assert.deepEqual(stream.previews, [16]);
  t.mock.timers.tick(179);
  assert.equal(incoming.length, 0);
  assert.equal(stream.finish.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0][2], stream);
  assert.deepEqual(stream.audio(), incoming[0][1]);
  assert.equal(stream.cancel.mock.callCount(), 0);
});

function mockDecodedFrames(t: TestContext) {
  // Control the exact 20 ms frames without residual sound from the Opus decoder.
  const voiced = pcm.subarray(0, 320 * 4), quiet = Buffer.alloc(320 * 4);
  t.mock.method(OpusScript.prototype, 'decode', (packet: Buffer) => packet.equals(silence) ? quiet : voiced);
}

test('streaming ASR sends the first frame past each Haas window and resets at the turn limit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  mockDecodedFrames(t);
  const first = recognition(t), second = recognition(t);
  const push = t.mock.method(first, 'push');
  const { online, start, incoming } = fixture(t, undefined, () => incoming.length ? second : first);
  online();
  const user = start('speaker')!;
  await setImmediate();
  for (let n = 0; n < 1000; n++) user.push(tone);
  assert.equal(incoming.length, 1);
  assert.deepEqual(first.audio(), incoming[0][1]);
  let ms = 0;
  const batches = push.mock.calls.map(call => ms += call.arguments[0].length / 32);
  for (let threshold = 1200; threshold < 20_000; threshold += 560) {
    assert.equal(batches.find(end => end > threshold), threshold + 20);
  }
  assert.ok(batches.length <= 20_000 / 160);
  for (let n = 0; n < 61; n++) user.push(tone);
  assert.equal(second.audio().length, 61 * 640);
  t.mock.timers.tick(300);
  await setImmediate();
  assert.equal(incoming.length, 2);
  assert.equal(incoming[1][2], second);
});

test('streaming ASR counts pre-roll and resumed audio towards the next Haas window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  mockDecodedFrames(t);
  const stream = recognition(t);
  const { online, start, incoming } = fixture(t, undefined, () => stream);
  online();
  const user = start('speaker')!;
  await setImmediate();
  for (let n = 0; n < 15; n++) user.push(silence); // Only the last 10 frames are retained.
  for (let n = 0; n < 40; n++) user.push(tone);
  for (let n = 0; n < 10; n++) user.push(silence);
  assert.deepEqual(stream.previews, [56]);
  user.push(tone);
  assert.equal(stream.audio().length, 61 * 640);
  for (let n = 0; n < 28; n++) user.push(tone);
  assert.equal(stream.audio().length, 89 * 640);
  user.push(tone);
  t.mock.timers.tick(120);
  assert.deepEqual(stream.previews, [56, 90]);
  t.mock.timers.tick(180);
  await setImmediate();
  assert.equal(incoming.length, 1);
  assert.deepEqual(stream.audio(), incoming[0][1]);
});

test('VOICE_SILENCE_MS applies to decoded silence, packet gaps and idle cleanup', async t => {
  const previous = process.env;
  process.env = { ...previous, VOICE_SILENCE_MS: '400' };
  t.after(() => { process.env = previous; });
  mockRefreshableTimers(t);
  mockDecodedFrames(t);
  const { online, start, incoming } = fixture(t);
  online();
  const packets = start('speaker')!, gap = start('other')!;
  await setImmediate();
  for (let n = 0; n < 10; n++) {
    packets.push(tone);
    gap.push(tone);
  }
  // Decode 20 ms frames without advancing the clock to isolate the sample count.
  for (let n = 0; n < 19; n++) packets.push(silence);
  assert.equal(incoming.length, 0);
  packets.push(silence);
  assert.deepEqual(incoming.map(([id]) => id), ['speaker']);

  t.mock.timers.tick(20);
  gap.push(silence);
  t.mock.timers.tick(379);
  assert.equal(incoming.length, 1);
  assert.equal(packets.destroyed, false);
  t.mock.timers.tick(1);
  assert.deepEqual(incoming.map(([id]) => id), ['speaker', 'other']);
  assert.equal(packets.destroyed, true);
  assert.equal(gap.destroyed, false);
  t.mock.timers.tick(20);
  assert.equal(gap.destroyed, true);
  assert.equal(incoming.length, 2);
});

test('utterances carry the first voiced frame time across pre-roll, pauses and segmentation', async t => {
  mockRefreshableTimers(t);
  mockDecodedFrames(t);
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const { online, start, incoming } = fixture(t);
  online();
  const user = start('speaker')!;
  await setImmediate();
  for (let i = 0; i < 5; i++) user.push(silence);
  now = 200;
  user.push(tone);
  now = 220;
  for (let i = 0; i < 5; i++) user.push(tone);
  for (let i = 0; i < 5; i++) user.push(silence);
  now = 420;
  user.push(tone);
  for (let i = 0; i < 15; i++) user.push(silence);
  assert.equal(incoming[0][3], 200);
  now = 740;
  for (let i = 0; i < 6; i++) user.push(tone);
  now = 1140;
  t.mock.timers.tick(300);
  assert.equal(incoming[1][3], 740);
});

test('trailing silence counts towards the default 300 ms deadline even when packets stop', async t => {
  mockRefreshableTimers(t);
  mockDecodedFrames(t);
  const stream = recognition(t);
  const { online, start, incoming } = fixture(t, undefined, () => stream);
  online();
  const user = start('speaker')!;
  await setImmediate();
  for (let n = 0; n < 10; n++) user.push(tone);
  for (let n = 0; n < 5; n++) {
    t.mock.timers.tick(20);
    user.push(silence);
  }
  t.mock.timers.tick(20);
  assert.deepEqual(stream.previews, [15]);
  t.mock.timers.tick(179);
  assert.equal(incoming.length, 0);
  t.mock.timers.tick(1);
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0][2], stream);
  assert.deepEqual(incoming[0][1], stream.audio());
  // The subscription expires 300 ms after the last packet, independently of the turn.
  assert.equal(user.destroyed, false);
  t.mock.timers.tick(100);
  await setImmediate();
  assert.equal(user.destroyed, true);
  assert.equal(stream.cancel.mock.callCount(), 0);
  assert.equal(incoming.length, 1);
});

test('resuming after a short pause restarts the silence deadline without streaming ASR', async t => {
  mockRefreshableTimers(t);
  mockDecodedFrames(t);
  const { online, start, incoming } = fixture(t);
  online();
  const user = start('speaker')!;
  await setImmediate();
  for (let n = 0; n < 5; n++) user.push(tone);
  t.mock.timers.tick(20);
  user.push(silence);
  t.mock.timers.tick(279);
  user.push(tone);
  t.mock.timers.tick(20);
  user.push(silence);
  t.mock.timers.tick(279);
  assert.equal(incoming.length, 0);
  t.mock.timers.tick(1);
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0][1].length, 8 * 640);
});

test('voice segments after 300 ms of decoded silence and keeps shorter pauses in the same turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  mockDecodedFrames(t);
  const stream = recognition(t), open = t.mock.fn(() => stream);
  const { online, start, incoming } = fixture(t, undefined, open);
  online();
  const user = start('speaker')!;
  await setImmediate();
  for (let n = 0; n < 10; n++) user.push(tone);
  for (let n = 0; n < 5; n++) user.push(silence);
  assert.deepEqual(stream.previews, []);
  user.push(silence);
  assert.deepEqual(stream.previews, [16]);
  for (let n = 0; n < 8; n++) user.push(silence);
  user.push(tone);
  assert.equal(stream.audio().length, 25 * 640);
  for (let n = 0; n < 14; n++) user.push(silence);
  assert.equal(incoming.length, 0);
  user.push(silence);
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0][1].length, 40 * 320 * 2);
  assert.equal(open.mock.callCount(), 1);
  assert.deepEqual(stream.previews, [16, 31]);
  // The resumed turn includes the intervening silence exactly once, up to the new preview.
  assert.deepEqual(stream.audio(), incoming[0][1].subarray(0, 31 * 640));
  assert.equal(incoming[0][2], stream);
  t.mock.timers.tick(300);
  assert.equal(incoming.length, 1);
});

test('revocation and disconnection cancel pending recognition without submitting a turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const speaker = recognition(t), other = recognition(t);
  const { online, start, incoming, blocked, connection, initial } = fixture(t, undefined,
    id => id === 'speaker' ? speaker : other);
  online();
  const a = start('speaker')!, b = start('other')!;
  for (let n = 0; n < 10; n++) { a.push(tone); b.push(tone); }
  await setImmediate();
  blocked.add('speaker');
  t.mock.timers.tick(120);
  assert.deepEqual(speaker.previews, []);
  assert.deepEqual(other.previews, [10]);
  a.push(tone);
  await setImmediate();
  assert.equal(speaker.cancel.mock.callCount(), 1);
  assert.equal(other.cancel.mock.callCount(), 0);
  connection.state = initial;
  await setImmediate();
  t.mock.timers.tick(300);
  assert.equal(other.cancel.mock.callCount(), 1);
  assert.equal(incoming.length, 0);
});

test('voice bounds continuous input and handles encoded silence, stream failures and cleanup', async t => {
  const { online, start, incoming, error, voice } = fixture(t);
  online();
  const user = start('speaker')!;
  await setImmediate();
  for (let n = 0; n < 1010; n++) user.push(tone);
  for (let n = 0; n < 50; n++) user.push(silence);
  assert.equal(incoming.length, 2);
  assert.equal(incoming[0][1].length, 20 * 16_000 * 2);
  user.push(Buffer.alloc(OpusScript.MAX_PACKET_SIZE + 1));
  await setImmediate();
  assert.equal(error.mock.callCount(), 1);
  assert.ok(user.destroyed);
  const next = start('speaker')!;
  voice.destroy();
  assert.ok(next.destroyed);
  assert.equal(getVoiceConnection('guild'), undefined);
});

test('voice preserves quiet input below the old gate and distinguishes silent streams from missing audio', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { online, start, incoming, input } = fixture(t);
  online();
  const mic = start('speaker')!, muted = start('muted')!;
  start('unreadable');
  const quiet = Buffer.from(pcm);
  for (let i = 0; i < quiet.length; i += 2) quiet.writeInt16LE(Math.trunc(pcm.readInt16LE(i) / 240), i);
  const encoder = new OpusCodec(48_000, 2);
  try {
    for (let i = 0; i < 50; i++) {
      mic.push(i < 30 ? silence : encoder.encode(quiet, 960));
      muted.push(silence);
    }
  } finally { encoder.delete(); }
  await setImmediate();
  t.mock.timers.tick(300);
  await setImmediate();
  assert.deepEqual(incoming.map(([id]) => id), ['speaker']);
  assert.ok(incoming[0][1].length <= 600 * 32);
  assert.ok(incoming[0][1].length >= 500 * 32);
  assert.ok(input.mock.calls.some(({ arguments: [id, state] }) => id === 'muted' && state === 'padding'));
  assert.ok(input.mock.calls.some(({ arguments: [id, state] }) => id === 'unreadable' && state === 'unreadable'));
});

test('voice preserves a stereo microphone with inverted channels that cancel in a mono decoder', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { online, start, incoming, input } = fixture(t);
  online();
  const mic = start('speaker')!;
  const inverted = Buffer.from(pcm);
  for (let i = 0; i < pcm.length; i += 4) inverted.writeInt16LE(-pcm.readInt16LE(i), i + 2);
  const encoder = new OpusCodec(48_000, 2);
  const original = new OpusCodec(16_000, 1);
  let energy = 0;
  try {
    for (let i = 0; i < 20; i++) {
      const packet = encoder.encode(inverted, 960);
      const downmix = original.decode(packet);
      for (let j = 0; j < downmix.length; j += 2) energy += downmix.readInt16LE(j) ** 2;
      mic.push(packet);
    }
  } finally { encoder.delete(); original.delete(); }
  await setImmediate();
  t.mock.timers.tick(300);
  await setImmediate();
  assert.ok(Math.sqrt(energy / (20 * 320)) < 8);
  assert.ok(input.mock.calls.some(({ arguments: [, state] }) => state === 'singleChannel'));
  assert.equal(incoming.length, 1);
  const samples = incoming[0][1];
  assert.equal(samples.length, 20 * 320 * 2);
  assert.ok(samples.some((_, i) => i % 2 === 0 && samples.readInt16LE(i) > 5000));
});

test('voice distinguishes lost media followed by silence from silence transmitted by the client', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { online, connection, start, incoming, input } = fixture(t);
  online();
  assert.equal(connection.state.status, VoiceConnectionStatus.Ready);
  const network = connection.state.networking.state;
  assert.equal(network.code, NetworkingStatusCode.Ready);
  connection.receiver.ssrcMap.update({ userId: 'speaker', audioSSRC: 33 });
  const packet = Buffer.alloc(12);
  packet[0] = 0x80;
  packet[1] = 120;
  packet.writeUInt32BE(33, 8);
  for (let i = 0; i < 15; i++) network.udp.emit('message', packet);
  const stream = connection.receiver.subscriptions.get('speaker')!;
  stream.push(silence);
  const quiet = start('other')!;
  const encoder = new OpusCodec(48_000, 1, OpusScript.Application.VOIP);
  try {
    for (let i = 0; i < 10; i++) quiet.push(encoder.encode(Buffer.alloc(1920), 960));
  } finally { encoder.delete(); }
  await setImmediate();
  t.mock.timers.tick(300);
  await setImmediate();
  assert.equal(incoming.length, 0);
  assert.ok(input.mock.calls.some(({ arguments: [id, state] }) => id === 'speaker' && state === 'unreadable'));
  assert.ok(input.mock.calls.some(({ arguments: [id, state] }) => id === 'other' && state === 'silent'));
});

test('a microphone holds playback up to segmentation or stream loss even without streaming ASR', async t => {
  mockRefreshableTimers(t);
  mockDecodedFrames(t);
  const released = t.mock.fn();
  const speaking = t.mock.fn(() => released);
  const { online, start, voice } = fixture(t, undefined, undefined, { speaking });
  online();
  const input = start('speaker')!;
  await setImmediate();
  for (let n = 0; n < 8; n++) input.push(tone);
  assert.equal(speaking.mock.callCount(), 1);
  for (let n = 0; n < 14; n++) input.push(silence);
  assert.equal(released.mock.callCount(), 0);
  input.push(silence);
  assert.equal(released.mock.callCount(), 1);
  input.push(tone);
  assert.equal(speaking.mock.callCount(), 2);
  voice.stopUser('speaker');
  await setImmediate();
  assert.equal(released.mock.callCount(), 2);
});

test('the first buffered packet waits for a quiet room, later packets do not stop', { timeout: 5000 }, async t => {
  const ready = Promise.withResolvers<void>();
  const gate = t.mock.fn(() => ready.promise);
  const { online, voice, outgoing } = fixture(t, undefined, undefined, { beforePlayback: gate });
  online();
  const started = t.mock.fn();
  const playback = voice.play(Buffer.concat([pcm, pcm]), new AbortController().signal, started);
  await setImmediate();
  assert.equal(gate.mock.callCount(), 1);
  assert.equal(started.mock.callCount(), 0);
  assert.equal(outgoing.length, 0);
  ready.resolve();
  await playback;
  assert.equal(gate.mock.callCount(), 1);
  assert.equal(started.mock.callCount(), 1);
});

test('voice plays 48 kHz stereo Opus in 20 ms frames, pads the tail and rejects invalid output', async t => {
  const log = t.mock.method(logger, 'log', () => {});
  const { voice, online, outgoing } = fixture(t);
  const normal = new AbortController();
  online();
  await voice.play(Buffer.concat([pcm, pcm, pcm.subarray(0, 128)]), normal.signal);
  const frames = outgoing.filter(packet => !packet.equals(silence));
  assert.equal(frames.length, 3);
  assert.ok(!log.mock.calls.some(call => /無音挿入 [1-9]/.test(String(call.arguments[0]))));
  const decoder = new OpusCodec(48_000, 2);
  try {
    const output = decoder.decode(frames[0]);
    assert.equal(output.length, pcm.length);
    assert.ok(output.some(byte => byte !== 0));
  } finally { decoder.delete(); }
  await assert.rejects(voice.play(Buffer.alloc(3), normal.signal), /Invalid voice output/);
});

test('voice sends a complete frame before synthesis ends and resumes across a long gap without padding chunks', {
  timeout: 5_000,
}, async t => {
  const log = t.mock.method(logger, 'log', () => {});
  const { voice, online, connection, outgoing } = fixture(t);
  online();
  assert.equal(connection.state.status, VoiceConnectionStatus.Ready);
  const network = connection.state.networking;
  const gap = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const tail = Promise.withResolvers<void>();
  const started = t.mock.fn();
  const encode = t.mock.method(OpusScript.prototype, 'encode');
  const send = network.prepareAudioPacket.bind(network);
  t.mock.method(network, 'prepareAudioPacket', (packet: Buffer) => {
    send(packet);
    if (outgoing.length === 8) gap.resolve();
  });
  async function* source() {
    yield pcm.subarray(0, 128);
    await complete.promise;
    yield Buffer.concat([pcm.subarray(128), pcm.subarray(0, 512)]);
    await tail.promise;
    yield pcm.subarray(512);
    yield pcm.subarray(0, 128);
  }
  const playing = voice.play(source(), new AbortController().signal, started);
  await setImmediate();
  assert.equal(started.mock.callCount(), 0);
  complete.resolve();
  await gap.promise;
  assert.deepEqual(outgoing[0], tone);
  assert.ok(outgoing.slice(1).every(packet => packet.equals(silence)));
  assert.equal(started.mock.callCount(), 1);
  tail.resolve();
  await playing;
  assert.equal(started.mock.callCount(), 1);
  assert.equal(outgoing.filter(packet => !packet.equals(silence)).length, 3);
  const resumed = outgoing.findIndex((packet, index) => index > 0 && !packet.equals(silence));
  const ms = (resumed - 1) * 20;
  const reports = log.mock.calls.map(call => String(call.arguments[0])).filter(line => line.includes('無音挿入'));
  assert.equal(reports.length, 1);
  assert.ok(reports[0].includes(`無音挿入 1 回、計 ${ms} ms、最長 ${ms} ms`));
  assert.match(reports[0], /Opus 生成間隔は最大 \d+ ms。$/);
  assert.deepEqual(encode.mock.calls.map(call => call.arguments[0]), [
    pcm, pcm, Buffer.concat([pcm.subarray(0, 128), Buffer.alloc(pcm.length - 128)]),
  ]);
});

test('voice rejects stream errors during buffering or playback and releases the player for the next reply', async t => {
  const { voice, online } = fixture(t);
  online();
  const signal = AbortSignal.timeout(5_000);
  const started = Promise.withResolvers<void>();
  async function* source(play: boolean) {
    if (play) {
      yield pcm;
      await started.promise;
    }
    throw new Error('synthesis failed');
  }
  await assert.rejects(voice.play(source(false), signal), /synthesis failed/);
  await assert.rejects(voice.play(source(true), signal, started.resolve), /synthesis failed/);
  await assert.rejects(voice.play((async function* () {})(), signal), /Invalid voice output/);
  await voice.play(pcm, signal);
});

test('interrupting a stalled stream releases playback immediately and ignores late audio', async t => {
  const { voice, online, outgoing } = fixture(t);
  online();
  const controller = new AbortController();
  const tail = Promise.withResolvers<void>();
  const stopped = t.mock.fn();
  async function* source() {
    try {
      yield pcm;
      await tail.promise;
      yield pcm;
    } finally { stopped(); }
  }
  const started = Promise.withResolvers<void>();
  const playing = voice.play(source(), controller.signal, started.resolve);
  await started.promise;
  controller.abort();
  await assert.rejects(playing, { name: 'AbortError' });
  const count = outgoing.length;
  const next = voice.play(pcm, AbortSignal.timeout(5_000));
  tail.resolve();
  await next;
  assert.equal(stopped.mock.callCount(), 1);
  assert.equal(outgoing.slice(count).filter(packet => !packet.equals(silence)).length, 1);
});

test('voice scales both output channels before Opus and smooths live volume changes without altering the source', async t => {
  const levels = [50, 100, 100, 25, 25];
  const { voice, online } = fixture(t, () => levels.shift()!);
  online();
  const encode = t.mock.method(OpusScript.prototype, 'encode');
  const pair = Buffer.alloc(4);
  pair.writeInt16LE(12000, 0);
  pair.writeInt16LE(-8000, 2);
  const source = Buffer.alloc(pcm.length * levels.length, pair);
  const original = Buffer.from(source);
  await voice.play(source, new AbortController().signal);
  assert.deepEqual(source, original);
  const frames = encode.mock.calls.map(call => call.arguments[0]);
  const sample = (frame: Buffer, n: number) => [frame.readInt16LE(n * 4), frame.readInt16LE(n * 4 + 2)];
  assert.equal(frames.length, 5);
  assert.deepEqual(sample(frames[0], 0), [6000, -4000]);
  assert.deepEqual(sample(frames[1], 479), [9000, -6000]);
  assert.deepEqual(frames[2], original.subarray(0, pcm.length));
  assert.deepEqual(sample(frames[3], 479), [7500, -5000]);
  assert.deepEqual(sample(frames[4], 959), [3000, -2000]);
});

test('voice cancels pending joins and allows transient reconnects before releasing a lost connection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { voice, online, initial, connection, start, disconnected } = fixture(t);
  const abort = new AbortController();
  const pending = voice.ready(abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  online();
  await voice.ready(new AbortController().signal);
  const user = start('speaker')!;
  connection.state = initial;
  assert.ok(user.destroyed);
  t.mock.timers.tick(5_000);
  online();
  t.mock.timers.tick(10_000);
  assert.equal(disconnected.mock.callCount(), 0);
  connection.state = initial;
  t.mock.timers.tick(10_000);
  assert.equal(disconnected.mock.callCount(), 1);
  assert.equal(getVoiceConnection('guild'), undefined);
  await assert.rejects(voice.ready(new AbortController().signal), { name: 'AbortError' });
});
