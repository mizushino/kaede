import { resolveBotEnv } from '../src/core/config.js';
import { bufferedPlaybackFrames } from '../src/discord/voice/pcm.js';
import { createLocalASR, createSpeech, streamReply, type Speech } from '../src/discord/voice/speech.js';
import OpusScript from 'opusscript';

// Check both models and the actual Discord codec without logging in or using a microphone.
const target = process.argv[2];
const asrOnly = target === '--asr-only';
const env = target && !asrOnly ? resolveBotEnv(target, {}) : {};
const speech = asrOnly ? createLocalASR() : createSpeech(env);
const signal = AbortSignal.timeout(240_000);
const encoder = new OpusScript(48_000, 2);
const decoder = new OpusScript(16_000, 1);
try {
  await speech.ready(signal);
  if (!('synthesize' in speech)) {
    if (await speech.transcribe(Buffer.alloc(32_000), signal) !== '') throw new Error('無音を誤認識しました。');
    const stream = speech.startRecognition?.(signal);
    if (stream) {
      stream.push(Buffer.alloc(32_000));
      stream.push(Buffer.alloc(32_000));
      stream.push(Buffer.alloc(0), true);
      if (await stream.finish() !== '') throw new Error('ストリーミングで無音を処理できませんでした。');
      console.log('Haas-ja-v1.5 の一括認識とストリーミング認識で無音入力を確認しました。');
    } else {
      console.warn('一括認識で無音入力を確認しました。ストリーミングは利用できません。');
    }
  } else {
    await checkSpeech(speech);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('ECONNREFUSED')) {
    console.error('音声合成 API への接続が拒否されました。接続先、サーバーの待ち受けアドレスと公開ポートを確認してください。');
  } else if (/HTTP 40[13]/.test(message)) {
    console.error('音声合成 API の認証に失敗しました。対象ボットの VOICE_API_KEY を確認してください。');
  } else if (message.startsWith('Speech worker stopped') || message.includes('Irodori-TTS v5 unavailable')) {
    const command = asrOnly || env.VOICE_API_BASE_URL ? 'npm run voice:setup -- --asr-only' : 'npm run voice:setup';
    console.error('音声モデルを起動できません。%s で準備してください。', command);
  } else {
    throw error;
  }
  process.exitCode = 1;
} finally {
  encoder.delete();
  decoder.delete();
  speech.close();
}

async function checkSpeech(speech: Speech) {
  const start = performance.now();
  const audio = streamReply(speech, ['[calm] こんにちは、今日はいい天気ですね。'], signal);
  const frames: Buffer[] = [];
  let first = 0;
  for await (const frame of bufferedPlaybackFrames(audio, signal)) {
    const packet = encoder.encode(frame, 960);
    if (!frames.length) first = performance.now();
    frames.push(decoder.decode(packet));
  }
  const at = performance.now();
  const text = await speech.transcribe(Buffer.concat(frames), signal);
  const voice = speech.remoteVoice;
  console.log('Irodori-TTS v5（%s）→ Opus → Haas-ja-v1.5', voice ? 'API / ' + voice : `ローカル ${speech.localDevice} / PDD4`);
  console.log('最初の Opus フレームまで %d ms / 合成と変換 %d ms / 認識 %d ms',
    Math.round(first - start), Math.round(at - start), Math.round(performance.now() - at));
  if (!/こんにちは|天気/.test(text)) throw new Error('日本語の読み上げと認識を確認できませんでした。');
}
