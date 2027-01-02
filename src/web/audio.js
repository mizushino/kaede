import { VowelMeter, vowels } from './visemes.ts';

const closed = new Float32Array(vowels.length);
let context, output, installed;

export async function unlockAudio() {
  context ??= new AudioContext();
  await context.resume();
}

function level(samples) {
  let sum = 0;
  for (const value of samples) sum += value * value;
  return Math.sqrt(sum / samples.length);
}

export function mouth(dt) {
  if (!output || context.state !== 'running') return closed;
  const { analyser, spectrum, meter } = output;
  analyser.getFloatFrequencyData(spectrum);
  return meter.update(spectrum, dt);
}

// Accumulate network fragments and schedule continuous PCM on the browser clock.
// One analyser per reply keeps the previous vowel out of the next playback.
export async function play(body, signal, onStart) {
  signal.throwIfAborted();
  const analyser = context.createAnalyser();
  analyser.fftSize = context.sampleRate > 64000 ? 4096 : 2048;
  analyser.smoothingTimeConstant = 0;
  const meter = new VowelMeter(context.sampleRate, analyser.fftSize);
  const spectrum = new Float32Array(analyser.frequencyBinCount);
  output = { analyser, spectrum, meter };
  analyser.connect(context.destination);
  const reader = body.getReader();
  const stop = () => {
    if (output?.analyser === analyser) output = undefined;
    analyser.disconnect();
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', stop, { once: true });
  let cursor = 0;
  let buf = new Uint8Array(0);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (!done) {
        const next = new Uint8Array(buf.length + value.length);
        next.set(buf);
        next.set(value, buf.length);
        buf = next;
        if (buf.length < 9600) continue;
      }
      if (buf.length >= 2) {
        const length = Math.floor(buf.length / 2);
        const block = context.createBuffer(1, length, 48000);
        const out = block.getChannelData(0);
        const input = new DataView(buf.buffer);
        for (let i = 0; i < length; i++) out[i] = input.getInt16(i * 2, true) / 32768;
        buf = buf.slice(length * 2);
        const node = context.createBufferSource();
        node.buffer = block;
        node.connect(analyser);
        const first = !cursor;
        cursor = Math.max(context.currentTime + .025, cursor);
        node.start(cursor);
        if (first) onStart?.();
        cursor += block.duration;
      }
      if (done) break;
    }
    if (!cursor || buf.length) throw new Error('音声を再生できませんでした。');
    while (!signal.aborted && context.currentTime < cursor) await new Promise(resolve => setTimeout(resolve, 45));
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
  }
}

async function pcm16(frames) {
  const source = context.createBuffer(1, frames.length * frames[0].length, context.sampleRate);
  frames.forEach((f, i) => source.copyToChannel(f, 0, i * f.length));
  const offline = new OfflineAudioContext(1, Math.min(320000, Math.floor(source.duration * 16000)), 16000);
  const player = offline.createBufferSource();
  player.buffer = source;
  player.connect(offline.destination);
  player.start();
  const data = (await offline.startRendering()).getChannelData(0);
  const bytes = new DataView(new ArrayBuffer(data.length * 2));
  data.forEach((v, i) => bytes.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, v)) * 32767), true));
  return bytes.buffer;
}

export async function listen(signal, { ready, status, send, fail }) {
  await unlockAudio();
  installed ??= context.audioWorklet.addModule('/mic.js');
  await installed;
  signal.throwIfAborted();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const release = () => stream.getTracks().forEach(track => track.stop());
  if (signal.aborted) return release();
  signal.addEventListener('abort', release, { once: true });
  const source = context.createMediaStreamSource(stream);
  const worklet = new AudioWorkletNode(context, 'mic');
  source.connect(worklet);
  worklet.connect(context.destination);
  signal.addEventListener('abort', () => {
    source.disconnect();
    worklet.disconnect();
    worklet.port.close();
  }, { once: true });
  stream.getAudioTracks()[0].onended = fail;
  let frames = [], speaking = false, loud = 0, silence = 0, processing = false;
  function clear() { frames = []; loud = silence = 0; speaking = false; }
  worklet.port.onmessage = async ({ data }) => {
    if (signal.aborted || processing) return;
    if (!ready()) return clear();
    const voiced = level(data) > .014;
    frames.push(data);
    loud = voiced ? loud + 1 : 0;
    if (!speaking) {
      if (frames.length > 8) frames.shift();
      if (loud < 3) return;
      speaking = true;
      status('聞いています…');
    }
    silence = voiced ? 0 : silence + 1;
    if (silence < 14 && frames.length < 500) return;
    processing = true;
    try {
      const bytes = await pcm16(frames);
      if (!signal.aborted) await send(bytes);
    } catch {
      if (!signal.aborted) fail();
    } finally {
      clear();
      processing = false;
    }
  };
  status('話しかけてください');
}
