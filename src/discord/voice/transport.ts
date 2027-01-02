import { Readable } from 'node:stream';
import {
  AudioPlayerStatus, createAudioPlayer, createAudioResource, entersState, joinVoiceChannel,
  NetworkingStatusCode, RTP_OPUS_PAYLOAD_TYPE, StreamType, VoiceConnectionStatus, type AudioReceiveStream, type VoiceUserData,
} from '@discordjs/voice';
import type { VoiceChannel } from 'discord.js';
import { voiceSilenceMs } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { OpusCodec } from './opus.js';
import { bufferedPlaybackFrames, MAX_PCM_BYTES } from './pcm.js';
import type { Recognition } from './speech.js';

type Output = Buffer | AsyncIterable<Buffer>;

export interface VoiceTransport {
  ready(signal: AbortSignal): Promise<void>;
  resumeListening(): void;
  play(pcm: Output, signal: AbortSignal, onStart?: () => void): Promise<void>;
  stopUser(userId: string): void;
  destroy(): void;
}

export type VoiceInput = 'source' | 'packet' | 'decoded' | 'singleChannel' | 'unreadable' | 'silent' | 'padding' | 'quiet';

interface Hooks {
  allowed(userId: string): boolean;
  participants(): Iterable<string>;
  volume?(): number;
  input?(userId: string, state: VoiceInput): void;
  speaking?(userId: string): (() => void) | undefined;
  beforePlayback?(signal: AbortSignal): Promise<void>;
  startRecognition?(userId: string): Recognition | undefined;
  utterance(userId: string, pcm: Buffer, recognition: Recognition | undefined, startedAt: number): void;
  disconnected(): void;
  error(): void;
}

const PREVIEW_MS = 120;
const INPUT_BYTES_PER_MS = 16 * 2; // 16 kHz mono PCM16
const MIN_VOICE_BYTES = 100 * INPUT_BYTES_PER_MS;
const BATCH_BYTES = 160 * INPUT_BYTES_PER_MS;
// Match voice/asr.py: Haas consumes 7 frames of 80 ms with 8 frames of lookahead.
// Its ready() check requires strictly more audio than the end of each window.
const ASR_STEP_BYTES = 7 * 80 * INPUT_BYTES_PER_MS;
const ASR_WINDOW_BYTES = ASR_STEP_BYTES + 8 * 80 * INPUT_BYTES_PER_MS;
const PREROLL_BYTES = 200 * INPUT_BYTES_PER_MS;
const MIN_RMS = 8; // About -72 dBFS. Haas can still recognize speech near this level.
const MAX_TURN_BYTES = 20_000 * INPUT_BYTES_PER_MS;
const OPUS_SILENCE = Buffer.from([0xf8, 0xff, 0xfe]);

// A microphone routed to stereo with opposite polarities disappears in a
// conventional mono downmix. Use one channel when averaging cancels the signal.
function mono(stereo: Buffer) {
  const pcm = Buffer.allocUnsafe(stereo.length / 2);
  let total = 0, mixed = 0;
  for (let i = 0; i < stereo.length; i += 4) {
    const left = stereo.readInt16LE(i), right = stereo.readInt16LE(i + 2);
    const sample = (left + right) >> 1;
    total += left * left + right * right;
    mixed += sample * sample;
    pcm.writeInt16LE(sample, i / 2);
  }
  const singleChannel = mixed * 8 < total && total > (stereo.length / 2) * MIN_RMS ** 2;
  if (singleChannel) {
    for (let i = 0; i < stereo.length; i += 4) pcm.writeInt16LE(stereo.readInt16LE(i), i / 2);
  }
  return { pcm, singleChannel };
}

type Reception = { received: number; decoded: number; silence: number };

// Discord can send either a gap in packets or a run of encoded silence.
// Keep the decoder local to one speaker, including across short pauses.
function listen(stream: AudioReceiveStream, userId: string, hooks: Hooks, stats: Reception, silenceMs: number) {
  const decoder = new OpusCodec(16_000, 2);
  const frames: Buffer[] = [];
  let bytes = 0, voiced = 0, quiet = 0, peakRms = 0;
  let startedAt = 0;
  let segmented = false, switched = false;
  let recognition: Recognition | undefined;
  let stopped: (() => void) | undefined;
  let sent = 0, sentBytes = 0, previewed = false;
  let windowEnd = ASR_WINDOW_BYTES;
  let gap: NodeJS.Timeout | undefined;
  let utteranceEnd: NodeJS.Timeout | undefined;
  function send(preview = false) {
    if (!recognition || previewed) return;
    if (bytes > sentBytes || preview) {
      recognition.push(Buffer.concat(frames.slice(sent), bytes - sentBytes), preview);
      sent = frames.length;
      sentBytes = bytes;
      while (sentBytes > windowEnd) windowEnd += ASR_STEP_BYTES;
      previewed = preview;
    }
  }
  // Compute a possible ending during the silence wait. More voice invalidates
  // that ending and the next push includes all intervening quiet frames.
  function preview() {
    if (!stream.destroyed && hooks.allowed(userId)) send(true);
  }
  function flush() {
    if (!voiced || stream.destroyed) return;
    clearTimeout(utteranceEnd);
    utteranceEnd = undefined;
    clearTimeout(gap);
    gap = undefined;
    segmented = true;
    if (hooks.allowed(userId)) {
      if (voiced >= MIN_VOICE_BYTES) {
        send();
        hooks.utterance(userId, Buffer.concat(frames, bytes), recognition, startedAt);
        recognition = undefined; // The queue owns this stream now.
      } else {
        hooks.input?.(userId, 'quiet');
      }
    }
    recognition?.cancel();
    recognition = undefined;
    stopped?.();
    stopped = undefined;
    sent = sentBytes = 0;
    windowEnd = ASR_WINDOW_BYTES;
    previewed = false;
    frames.length = 0;
    bytes = voiced = quiet = peakRms = 0;
  }
  const idle = setTimeout(() => {
    if (stream.destroyed) return;
    flush();
    if (!segmented && hooks.allowed(userId)) {
      const lost = stats.received > stats.decoded + 5;
      if (!stats.decoded || (lost && stats.silence === stats.decoded)) hooks.input?.(userId, 'unreadable');
      else if (stats.silence === stats.decoded) hooks.input?.(userId, 'padding');
      else hooks.input?.(userId, peakRms <= 1 ? 'silent' : 'quiet');
    }
    stream.destroy();
  }, silenceMs);
  stream.once('close', () => {
    clearTimeout(idle);
    clearTimeout(utteranceEnd);
    clearTimeout(gap);
    recognition?.cancel();
    stopped?.();
    decoder.delete();
  });
  stream.on('data', (packet: Buffer) => {
    if (stream.destroyed) return;
    if (!hooks.allowed(userId)) return void stream.destroy();
    idle.refresh();
    let decoded: ReturnType<typeof mono>;
    try {
      decoded = mono(decoder.decode(packet));
    } catch {
      stream.destroy(new Error('Invalid Opus frame'));
      return;
    }
    if (packet.equals(OPUS_SILENCE)) stats.silence++;
    if (++stats.decoded === 1) hooks.input?.(userId, 'decoded');
    if (decoded.singleChannel && !switched) {
      switched = true;
      hooks.input?.(userId, 'singleChannel');
    }
    const frame = decoded.pcm;
    if (bytes + frame.length > MAX_TURN_BYTES) flush();
    let energy = 0;
    for (let offset = 0; offset < frame.length; offset += 2) energy += frame.readInt16LE(offset) ** 2;
    const rms = Math.sqrt(energy / (frame.length / 2));
    peakRms = Math.max(peakRms, rms);
    // Keep the gate low on quiet microphones, but let ordinary background
    // noise count as silence after a louder voice. Preserve soft consonants.
    if (rms > Math.max(MIN_RMS, Math.min(100, peakRms * 0.05))) {
      // A question can start during the silence wait. Timestamp the first
      // voiced frame, excluding pre-roll and retaining it across short pauses.
      if (!voiced) {
        startedAt = performance.now();
        stopped = hooks.speaking?.(userId);
      }
      // A few quiet packets can precede a gap. They keep the subscription
      // alive but must not restart the silence wait for this utterance.
      if (utteranceEnd) utteranceEnd.refresh();
      else utteranceEnd = setTimeout(flush, silenceMs);
      const before = voiced;
      voiced += frame.length;
      if (before < MIN_VOICE_BYTES && voiced >= MIN_VOICE_BYTES) {
        recognition = hooks.startRecognition?.(userId);
      }
      quiet = 0;
      previewed = false;
    } else if (voiced) {
      quiet += frame.length;
    }
    frames.push(frame);
    bytes += frame.length;
    while (!voiced && bytes > PREROLL_BYTES) bytes -= frames.shift()!.length;
    if (recognition && !previewed) {
      // Near a window boundary, combine the last batch with the first packet past it.
      const batchDue = bytes - sentBytes >= BATCH_BYTES && windowEnd - bytes >= BATCH_BYTES;
      if (quiet >= PREVIEW_MS * INPUT_BYTES_PER_MS) send(true);
      else if (bytes > windowEnd || batchDue) send();
      if (!gap) gap = setTimeout(preview, PREVIEW_MS);
      else if (!quiet) gap.refresh();
    }
    if (bytes === MAX_TURN_BYTES || quiet >= silenceMs * INPUT_BYTES_PER_MS) flush();
  });
}

// Encode on demand so live volume changes affect even a prefetched phrase.
async function* packets(pcm: Output, hooks: Hooks, signal: AbortSignal, idle: NodeJS.Timeout, missedFrames: () => number) {
  const encoder = new OpusCodec(48_000, 2);
  let previous: number | undefined;
  let lastPacketAt: number | undefined, maxInterval = 0;
  let gaps = 0, missing = 0, longest = 0;
  try {
    for await (const frame of bufferedPlaybackFrames(pcm, signal, () => missedFrames() > 0)) {
      // A participant may have started talking while TTS or buffering was in flight.
      if (previous === undefined && hooks.beforePlayback) await hooks.beforePlayback(signal);
      signal.throwIfAborted();
      idle.refresh();
      const percent = hooks.volume?.() ?? 100;
      const target = Number.isFinite(percent) ? Math.max(1, Math.min(100, percent)) / 100 : 1;
      const start = previous ?? target;
      if (start !== 1 || target !== 1) {
        // Ramp a live change over one frame, keeping left and right in sync.
        for (let i = 0; i < frame.length; i += 4) {
          const gain = start + (target - start) * (i + 4) / frame.length;
          frame.writeInt16LE(Math.round(frame.readInt16LE(i) * gain), i);
          frame.writeInt16LE(Math.round(frame.readInt16LE(i + 2) * gain), i + 2);
        }
      }
      previous = target;
      const packet = encoder.encode(frame, 960);
      const now = performance.now();
      if (lastPacketAt !== undefined) {
        maxInterval = Math.max(maxInterval, now - lastPacketAt);
        // The player clears missedFrames on the next successful read. Sample
        // just before resuming, excluding start-up and normal end padding.
        const missed = missedFrames();
        if (missed > 0) {
          gaps++;
          missing += missed;
          longest = Math.max(longest, missed);
        }
      }
      lastPacketAt = now;
      yield packet;
    }
  } finally {
    encoder.delete();
    if (gaps || maxInterval >= 60) {
      logger.log(`[Voice] 再生中の無音挿入 ${gaps} 回、計 ${missing * 20} ms、最長 ${longest * 20} ms。Opus 生成間隔は最大 ${Math.round(maxInterval)} ms。`);
    }
  }
}

export function connectVoice(channel: VoiceChannel, hooks: Hooks): VoiceTransport {
  const silenceMs = voiceSilenceMs();
  const connection = joinVoiceChannel({
    channelId: channel.id, guildId: channel.guild.id, adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: false, selfMute: false, daveEncryption: true,
  });
  const { receiver } = connection;
  // A TTS gap can exceed the default five missed frames. The playback
  // watchdog below handles stalled streams while the player sends silence.
  const player = createAudioPlayer({ behaviors: { maxMissedFrames: Infinity } });
  connection.subscribe(player);
  const closed = new AbortController();
  let recovery: NodeJS.Timeout | undefined;
  // SSRCMap.get(userId) returns the first match, which can be a retired SSRC.
  // Track the latest announcement even before eligibility, separately from
  // the sources that we actually ask Discord to send.
  const sources = new Map<string, number>();
  let requested = new Map<string, number>();
  const reception = new WeakMap<AudioReceiveStream, Reception>();
  let unwatch: (() => void) | undefined;
  function watchInput() {
    unwatch?.();
    if (connection.state.status !== VoiceConnectionStatus.Ready) return;
    const network = connection.state.networking.state;
    if (network.code !== NetworkingStatusCode.Ready) return;
    // Count only media for existing subscriptions, without retaining packets.
    // The receiver may drop a packet before the Opus decoder sees it.
    const received = (packet: Buffer) => {
      if (packet.length < 12 || packet[0] >> 6 !== 2 || (packet[1] & 127) !== RTP_OPUS_PAYLOAD_TYPE) return;
      const user = receiver.ssrcMap.get(packet.readUInt32BE(8));
      const stream = user && receiver.subscriptions.get(user.userId);
      const stats = stream && reception.get(stream);
      if (stats) stats.received++;
    };
    network.udp.on('message', received);
    unwatch = () => network.udp.off('message', received);
  }

  // Discord replaces the full media filter with each opcode 15 request.
  // https://docs.discord.com/developers/topics/voice-connections#media-sink-wants
  function syncSources() {
    if (closed.signal.aborted || connection.state.status !== VoiceConnectionStatus.Ready) return;
    const network = connection.state.networking.state;
    if (network.code !== NetworkingStatusCode.Ready) return;
    const next = new Map<string, number>();
    const wanted: Record<string, number> = { any: 0 };
    let changed = false;
    for (const id of hooks.participants()) {
      if (!hooks.allowed(id)) continue;
      const ssrc = sources.get(id);
      if (ssrc === undefined) continue;
      if (requested.get(id) !== ssrc) {
        hooks.input?.(id, 'source');
        changed = true;
      }
      next.set(id, ssrc);
      wanted[ssrc] = 100;
    }
    if (!changed && next.size === requested.size) return;
    network.ws.sendPacket({ op: 15, d: wanted });
    requested = next;
  }
  function stopListening() {
    for (const stream of receiver.subscriptions.values()) stream.destroy();
  }
  function start(userId: string) {
    if (closed.signal.aborted || connection.state.status !== VoiceConnectionStatus.Ready ||
        !hooks.allowed(userId) || receiver.subscriptions.has(userId) || receiver.subscriptions.size >= 8) return;
    const stream = receiver.subscribe(userId);
    const stats = { received: 0, decoded: 0, silence: 0 };
    reception.set(stream, stats);
    hooks.input?.(userId, 'packet');
    stream.on('error', () => hooks.error());
    try {
      listen(stream, userId, hooks, stats, silenceMs);
      // The library removes destroyed subscriptions asynchronously on close.
      stream.once('close', resumeTalkers);
    }
    catch { stream.destroy(); hooks.error(); }
  }
  // A continuous talker only emits 'start' once, even if that packet arrived
  // before the call notice or during the handshake.
  function resumeTalkers() {
    for (const userId of receiver.speaking.users.keys()) start(userId);
  }
  function resumeListening() {
    syncSources();
    resumeTalkers();
  }
  function source(old: VoiceUserData | undefined, { userId, audioSSRC }: VoiceUserData) {
    if (sources.get(userId) === audioSSRC) return;
    if (old && sources.get(old.userId) === audioSSRC) sources.delete(old.userId);
    sources.set(userId, audioSSRC);
    syncSources();
  }
  function removed({ userId, audioSSRC }: VoiceUserData) {
    if (sources.get(userId) !== audioSSRC) return;
    sources.delete(userId);
    syncSources();
  }
  function destroy() {
    if (closed.signal.aborted) return;
    closed.abort();
    clearTimeout(recovery);
    receiver.speaking.off('start', start);
    receiver.ssrcMap.off('update', source);
    receiver.ssrcMap.off('delete', removed);
    unwatch?.();
    stopListening();
    player.stop(true);
    if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
  }
  function disconnected() {
    if (closed.signal.aborted) return;
    destroy();
    hooks.disconnected();
  }
  receiver.speaking.on('start', start);
  receiver.ssrcMap.on('update', source);
  receiver.ssrcMap.on('delete', removed);
  connection.on('error', () => hooks.error());
  connection.on('stateChange', (before, after) => {
    if (closed.signal.aborted) return;
    if (after.status === VoiceConnectionStatus.Destroyed) return disconnected();
    if (after.status === VoiceConnectionStatus.Ready) {
      clearTimeout(recovery);
      if (before.status !== VoiceConnectionStatus.Ready) {
        requested.clear();
        watchInput();
      }
      resumeListening();
    } else if (before.status === VoiceConnectionStatus.Ready) {
      unwatch?.();
      stopListening();
      // Discord's voice library automatically renegotiates transient losses.
      recovery = setTimeout(disconnected, 10_000);
    }
  });
  async function ready(signal: AbortSignal) {
    const wait = AbortSignal.any([signal, closed.signal, AbortSignal.timeout(20_000)]);
    wait.throwIfAborted();
    await entersState(connection, VoiceConnectionStatus.Ready, wait);
    wait.throwIfAborted();
  }
  return {
    ready, destroy, resumeListening,
    stopUser(userId) {
      receiver.subscriptions.get(userId)?.destroy();
      syncSources();
    },
    async play(pcm, signal, onStart) {
      if (Buffer.isBuffer(pcm) && (!pcm.length || pcm.length % 4 || pcm.length > MAX_PCM_BYTES * 2)) {
        throw new Error('Invalid voice output');
      }
      await ready(signal);
      const stalled = new AbortController();
      const wait = AbortSignal.any([signal, closed.signal, stalled.signal]);
      wait.throwIfAborted();
      if (player.state.status !== AudioPlayerStatus.Idle) throw new Error('Voice player busy');
      // Each phrase has its own 180 s synthesis deadline and 30 s audio cap.
      const idle = setTimeout(() => stalled.abort(), Buffer.isBuffer(pcm) ? 45_000 : 195_000).unref();
      const stop = () => player.stop(true);
      wait.addEventListener('abort', stop, { once: true });
      // A participant's utterance can span playback, including an interrupted reply.
      if (onStart) player.once(AudioPlayerStatus.Playing, onStart);
      try {
        const missedFrames = () => player.state.status === AudioPlayerStatus.Playing ? player.state.missedFrames : 0;
        const stream = Readable.from(packets(pcm, hooks, wait, idle, missedFrames), { highWaterMark: 1 });
        player.play(createAudioResource(stream, { inputType: StreamType.Opus }));
        // entersState also rejects on an audio player error from the stream.
        await entersState(player, AudioPlayerStatus.Idle, wait);
        wait.throwIfAborted();
      } finally {
        clearTimeout(idle);
        wait.removeEventListener('abort', stop);
        if (onStart) player.off(AudioPlayerStatus.Playing, onStart);
        player.stop(true);
      }
    },
  };
}
