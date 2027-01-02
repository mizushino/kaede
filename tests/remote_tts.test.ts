import assert from 'node:assert/strict';
import { test } from 'node:test';
import { irodoriChunks } from '../src/discord/voice/irodori.js';
import { RemoteTTS } from '../src/discord/voice/remote_tts.js';
import { createSpeech, LocalASR } from '../src/discord/voice/speech.js';

const base = 'https://voice.example:8001/v1';
const small = 'irodori-tts-v5-small';
const caption = '明るく自然な声で話してください。';
const custom = { voice: 'custom', caption } as const;
const signal = new AbortController().signal;
const pcm = (bytes: number[]) =>
  new Response(Uint8Array.from(bytes), { headers: { 'Content-Type': 'audio/pcm' } });

for (const voice of ['voice1', 'voice2', 'voice3']) {
  test(`${voice} uses the registered voice without reading or sending a caption`, async t => {
    const bodies: unknown[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      bodies.push(await new Request(url, options).json());
      return pcm([1, 0]);
    });
    const speech = createSpeech({ VOICE_API_BASE_URL: base, VOICE_API_VOICE: voice }, '/no-voice-files');
    t.after(() => speech.close());
    assert.equal((await speech.synthesize('こんにちは。', signal)).length, 4);
    assert.deepEqual(bodies, [{
      model: 'irodori-tts', voice, input: 'こんにちは。',
      response_format: 'pcm', sample_rate: 48_000, language: 'ja', seed: 42,
    }]);
  });
}

test('selecting another voice preserves the API key and keeps the default and other voices independent', async t => {
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    requests.push(new Request(url, options));
    return pcm([1, 0]);
  });
  const env: NodeJS.ProcessEnv = { VOICE_API_BASE_URL: base, VOICE_API_VOICE: 'voice1', VOICE_API_KEY: 'test-key' };
  const speech = createSpeech(env);
  t.after(() => speech.close());
  delete env.VOICE_API_KEY;
  const preset = speech.forVoice('voice2');
  const designed = speech.forVoice('custom');
  assert.equal(speech.forVoice('voice2'), preset);
  assert.equal(speech.remoteVoice, 'voice1');
  await Promise.all([preset, designed, speech].map(source => source.synthesize('こんにちは。', signal)));
  assert.ok(requests.every(request => request.headers.get('Authorization') === 'Bearer test-key'));
  const bodies = await Promise.all(requests.map(request => request.json())) as Record<string, string>[];
  assert.deepEqual(bodies.map(({ voice, model, voice_caption }) => [voice, model, !!voice_caption]), [
    ['voice2', 'irodori-tts', false],
    ['none', 'irodori-tts', true],
    ['voice1', 'irodori-tts', false],
  ]);
});

test('a missing custom description leaves presets usable and closing cancels every voice', async t => {
  t.mock.method(globalThis, 'fetch', (_url: string, options: RequestInit) => new Promise<Response>((_, reject) => {
    const pending = options.signal!;
    pending.addEventListener('abort', () => reject(pending.reason), { once: true });
  }));
  const speech = createSpeech({ VOICE_API_BASE_URL: base, VOICE_API_VOICE: 'voice1' }, '/no-voice-files');
  assert.throws(() => speech.forVoice('custom'), { code: 'ENOENT' });
  const first = speech.synthesize('こんにちは。', signal);
  const second = speech.forVoice('voice3').synthesize('こんばんは。', signal);
  speech.close();
  await Promise.all([first, second].map(call => assert.rejects(call, { name: 'AbortError' })));
});

test('remote TTS prefers irodori-tts and duplicates 48 kHz mono PCM into stereo frames', async () => {
  const calls: Request[] = [];
  const remote = new RemoteTTS(base, 'test-key', custom, async (url, options) => {
    calls.push(new Request(url, options));
    if (calls.length === 1) return Response.json({ data: [{ id: small }, { id: 'irodori-tts' }] });
    // Split mid-sample, including both extremes of signed 16-bit PCM.
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(0, 128, 255));
        controller.enqueue(Uint8Array.of(127, 253, 255));
        controller.close();
      },
    }), { headers: { 'Content-Type': 'audio/pcm; rate=48000' } });
  });
  await remote.ready(signal);
  const output = await remote.synthesize('こんにちは。', signal);
  assert.deepEqual(calls.map(r => [r.method, r.url]), [
    ['GET', base + '/models'], ['POST', base + '/audio/speech'],
  ]);
  for (const request of calls) {
    assert.equal(request.redirect, 'error');
    assert.equal(request.credentials, 'omit');
    assert.equal(request.headers.get('Authorization'), 'Bearer test-key');
  }
  assert.equal(calls[1].headers.get('Content-Type'), 'application/json');
  assert.equal(calls[1].headers.get('Accept'), 'audio/pcm');
  assert.deepEqual(await calls[1].json(), {
    model: 'irodori-tts', voice: 'none', voice_caption: caption, input: 'こんにちは。',
    response_format: 'pcm', sample_rate: 48_000, language: 'ja', seed: 42,
  });
  assert.deepEqual(Array.from({ length: output.length / 2 }, (_, i) => output.readInt16LE(i * 2)), [
    -32768, -32768, 32767, 32767, -3, -3,
  ]);
});

test('v5-small sends the custom instruction and interpolates 24 kHz PCM into 48 kHz stereo', async () => {
  const bodies: unknown[] = [];
  const remote = new RemoteTTS(base, undefined, custom, async (_, options) => {
    if (options!.method === 'GET') return Response.json({ data: [{ id: small }] });
    bodies.push(JSON.parse(options!.body as string));
    return new Response(Uint8Array.of(255, 127, 0, 128, 3, 0, 2, 0),
      { headers: { 'Content-Type': 'audio/pcm; rate=24000' } });
  });
  await remote.ready(signal);
  const input = '[calm] こんにちは。';
  const output = await remote.synthesize(input, signal);
  assert.deepEqual(bodies, [{
    model: small, input, voice: 'custom', instruction: caption, language: 'ja', seed: 42, response_format: 'pcm',
  }]);
  assert.deepEqual(Array.from({ length: output.length / 2 }, (_, i) => output.readInt16LE(i * 2)), [
    32767, 32767, 0, 0, -32768, -32768, -16382, -16382, 3, 3, 2, 2, 2, 2, 2, 2,
  ]);
});

test('a preset streams v5-small before EOF and interpolates across incomplete samples', async () => {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
  const remote = new RemoteTTS(base, undefined, custom, async (_, options) => {
    if (options!.method === 'GET') return Response.json({ data: [{ id: small }] });
    assert.equal(JSON.parse(options!.body as string).voice, 'voice2');
    return new Response(body, { headers: { 'Content-Type': 'audio/pcm; rate=24000' } });
  });
  const preset = remote.forVoice({ voice: 'voice2' });
  await remote.ready(signal);
  const first = Promise.withResolvers<void>();
  const chunks: Buffer[] = [];
  const speaking = preset.stream('こんにちは。', signal, pcm => {
    chunks.push(pcm);
    first.resolve();
  });
  source.enqueue(Uint8Array.of(255, 127, 0, 128, 3));
  await first.promise;
  assert.equal(chunks[0].readInt16LE(), 32767);
  source.enqueue(Uint8Array.of(0, 2, 0));
  source.close();
  await speaking;
  const output = Buffer.concat(chunks);
  assert.deepEqual(Array.from({ length: output.length / 2 }, (_, i) => output.readInt16LE(i * 2)), [
    32767, 32767, 0, 0, -32768, -32768, -16382, -16382, 3, 3, 2, 2, 2, 2, 2, 2,
  ]);
});

test('interrupt and close cancel an open TTS response even while waiting for the next samples', async t => {
  for (const close of [false, true]) {
    const cancel = t.mock.fn();
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(Uint8Array.of(1, 0, 2, 0)); },
      cancel,
    }), { headers: { 'Content-Type': 'audio/pcm' } });
    const remote = new RemoteTTS(base, undefined, custom, async () => response);
    const first = Promise.withResolvers<void>();
    const caller = new AbortController();
    const speaking = remote.stream('こんにちは。', caller.signal, () => first.resolve());
    await first.promise;
    if (close) remote.close();
    else caller.abort();
    await assert.rejects(speaking, { name: 'AbortError' });
    assert.equal(cancel.mock.callCount(), 1);
  }
});

test('partial TTS response errors stop playback without resubmitting or disclosing the response', async () => {
  let calls = 0;
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const remote = new RemoteTTS(base, undefined, custom, async () => {
    calls++;
    return new Response(new ReadableStream({
      start(controller) {
        source = controller;
        controller.enqueue(Uint8Array.of(1, 0, 2, 0));
      },
    }), { headers: { 'Content-Type': 'audio/pcm' } });
  });
  const first = Promise.withResolvers<void>();
  const speaking = remote.stream('こんにちは。', signal, () => first.resolve());
  await first.promise;
  source.error(new Error('private'));
  await assert.rejects(speaking, { message: 'Voice API request failed' });
  assert.equal(calls, 1);
});

test('voices selected before and after ready share the negotiated model per bot and refresh on rejoin', async t => {
  let model = small;
  const bodies: unknown[] = [];
  t.mock.method(LocalASR.prototype, 'ready', async () => {});
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (options.method === 'GET') return Response.json({ data: [{ id: url === base + '/models' ? model : 'irodori-tts' }] });
    bodies.push(JSON.parse(options.body as string));
    return pcm([1, 0]);
  });
  const speech = createSpeech({ VOICE_API_BASE_URL: base, VOICE_API_VOICE: 'voice1' });
  const other = createSpeech({ VOICE_API_BASE_URL: 'https://other.example/v1', VOICE_API_VOICE: 'voice2' });
  t.after(() => { speech.close(); other.close(); });
  const before = speech.forVoice('voice2');
  await speech.ready(signal);
  const after = speech.forVoice('voice3');
  await other.ready(signal);
  const fields = { input: 'こんにちは。', language: 'ja', seed: 42, response_format: 'pcm' };
  const standard = { ...fields, model: 'irodori-tts', sample_rate: 48_000 };
  for (const source of [speech, before, after]) assert.equal((await source.synthesize(fields.input, signal)).length, 8);
  assert.equal((await other.synthesize(fields.input, signal)).length, 4);
  assert.deepEqual(bodies.splice(0), [
    ...['voice1', 'voice2', 'voice3'].map(voice => ({ ...fields, model: small, voice })),
    { ...standard, voice: 'voice2' },
  ]);
  speech.close();
  model = 'irodori-tts';
  await speech.ready(signal);
  for (const source of [before, after]) assert.equal((await source.synthesize(fields.input, signal)).length, 4);
  assert.deepEqual(bodies, ['voice2', 'voice3'].map(voice => ({ ...standard, voice })));
});

test('v5-small caps mono PCM at 30 seconds at 24 kHz and rejects a conflicting rate', async () => {
  const limit = 30 * 24_000 * 2;
  const responses = [
    Response.json({ data: [{ id: small }] }),
    new Response(new Uint8Array(limit).fill(1), { headers: { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' } }),
    new Response(new Uint8Array(limit + 2).fill(1), { headers: { 'Content-Type': 'audio/pcm' } }),
    new Response(Uint8Array.of(1, 0), { headers: { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '48000' } }),
  ];
  const remote = new RemoteTTS(base, undefined, custom, async () => responses.shift()!);
  await remote.ready(signal);
  assert.equal((await remote.synthesize('こんにちは。', signal)).length, 30 * 48_000 * 4);
  await assert.rejects(remote.synthesize('長すぎる。', signal));
  await assert.rejects(remote.synthesize('異なるレート。', signal));
});

test('remote TTS rejects incorrect types, incomplete, oversized and silent responses without retries or disclosure', async () => {
  const responses = [
    Response.json({ detail: 'private' }, { status: 401 }), Response.json({ detail: 'private' }),
    new Response(Uint8Array.of(1, 0), { headers: { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' } }),
    pcm([]), pcm([1]), pcm([0, 0]), pcm([82, 73, 70, 70]),
    new Response(Uint8Array.of(1, 2), { headers: { 'Content-Type': 'audio/pcm', 'Content-Length': '4' } }),
    new Response(Uint8Array.of(1, 2), { headers: { 'Content-Type': 'audio/pcm', 'Content-Length': '2880002' } }),
    new Response(new Uint8Array(2880002).fill(1), { headers: { 'Content-Type': 'audio/pcm' } }),
  ];
  for (const response of responses) {
    let calls = 0;
    const remote = new RemoteTTS(base, 'private', custom, async () => { calls++; return response; });
    await assert.rejects(remote.synthesize('private', signal), /^Error: (Voice API request failed( \(HTTP 401\))?|Invalid Irodori audio)$/);
    assert.equal(calls, 1);
  }
  const remote = new RemoteTTS(base, 'private', custom, async () => { throw new Error('private'); });
  await assert.rejects(remote.ready(signal), { message: 'Voice API request failed' });
  const offline = new RemoteTTS(base, 'private', custom, async () => {
    throw new TypeError('private', { cause: { code: 'ECONNREFUSED', address: 'private' } });
  });
  await assert.rejects(offline.ready(signal), { message: 'Voice API connection refused (ECONNREFUSED)' });
});

test('remote TTS handles unavailable services, cancellation, closing and a later rejoin without a key', async () => {
  const requests: Request[] = [];
  const remote = new RemoteTTS(base, undefined, custom, async (url, options) => {
    const request = new Request(url, options);
    requests.push(request);
    if (request.method === 'GET') return Response.json({ data: [{ id: 'other' }] });
    if (requests.length === 4) return pcm([1, 0]);
    return new Promise<Response>((_, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
    });
  });
  await assert.rejects(remote.ready(signal), /unavailable/);
  assert.throws(() => new RemoteTTS(base, undefined, { voice: 'custom', caption: ' ' }), /Invalid voice caption/);
  await assert.rejects(remote.synthesize(' ', signal), /Invalid speech text/);
  await assert.rejects(remote.synthesize('あ'.repeat(101), signal), /Invalid speech text/);
  await assert.rejects(remote.synthesize('a', AbortSignal.abort()), { name: 'AbortError' });
  const caller = new AbortController();
  const first = remote.synthesize('a', caller.signal);
  const second = remote.synthesize('b', signal);
  caller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(requests[2].signal.aborted, false);
  remote.close();
  await assert.rejects(second, { name: 'AbortError' });
  assert.equal((await remote.synthesize('c', signal)).length, 4);
  assert.ok(requests.every(r => !r.headers.has('Authorization')));
});

test('audio_too_long retries preserve both the Irodori delivery tag and enclosing scopes', async () => {
  const requests: string[] = [];
  const remote = new RemoteTTS(base, undefined, { voice: 'voice3' }, async (_, options) => {
    requests.push(JSON.parse(options!.body as string).input);
    if (requests.length === 1) return Response.json({ error: { code: 'audio_too_long' } }, { status: 400 });
    return pcm([1, 0]);
  });
  const tag = (line: string) => '[calm, matter-of-fact] <soft><slow>' + line + '</slow></soft>';
  const words = ['今日は寒いね。', '明日は晴れるよ。'];
  await remote.synthesize(tag(words.join('')), signal);
  assert.deepEqual(requests, [tag(words.join('')), ...words.map(tag)]);
});

test('overlong speech is split in order with bounded requests, ordinary errors are not retried', async () => {
  const inputs: string[] = [];
  const original = '東京の今日の天気を調べて教えて。';
  const rejected = (code: string) => Response.json({ error: { code, message: 'private' } }, { status: 400 });
  const service = new RemoteTTS(base, undefined, custom, async (url, options) => {
    inputs.push((await new Request(url, options).json() as { input: string }).input);
    return inputs.length === 1 ? rejected('audio_too_long') : pcm([inputs.length, 0]);
  });
  const output = await service.synthesize(original, signal);
  assert.equal(inputs.length, 3);
  assert.equal(inputs.slice(1).join(''), original);
  assert.deepEqual([output.readInt16LE(0), output.readInt16LE(4)], [2, 3]);
  for (const code of ['invalid_request', 'audio_too_long']) {
    let calls = 0;
    const broken = new RemoteTTS(base, undefined, custom, async () => { calls++; return rejected(code); });
    await assert.rejects(broken.synthesize(original, signal), e => !String(e).includes('private'));
    assert.equal(calls, code === 'invalid_request' ? 1 : 3);
  }
});

test('split TTS streams each part in order with a shared 30-second limit', async () => {
  let size = 0;
  const limit = 30 * 48_000;
  const received: number[] = [];
  const remote = new RemoteTTS(base, undefined, custom, async () => {
    received.push(size);
    if (received.length === 1) return Response.json({ error: { code: 'audio_too_long' } }, { status: 400 });
    if (received.length === 2) {
      return new Response(new Uint8Array(limit * 2).fill(1), { headers: { 'Content-Type': 'audio/pcm' } });
    }
    return pcm([1, 0]);
  });
  await assert.rejects(remote.stream('東京の今日の天気を調べて教えて。', signal, chunk => { size += chunk.length; }));
  assert.deepEqual(received, [0, 0, limit * 4]);
  assert.equal(size, limit * 4);
});

const rejectVoice = () => Response.json({ error: { code: 'invalid_argument', param: 'voice' } }, { status: 400 });

test('CPU retries split at sentence breaks and carry the delivery tag of each sentence', async () => {
  for (const [original, first, second] of [
    ['[calm] 晴れです。寒いです。', '[calm] 晴れです。', '[calm] 寒いです。'],
    ['[calm] <soft>はい｡</soft>\n[pause] どうぞ。', '[calm] <soft>はい｡</soft>', '[pause] どうぞ。'],
    ['[calm] <slow>はい\nどうぞ。</slow>', '[calm] <slow>はい</slow>', '[calm] <slow>どうぞ。</slow>'],
    ['<slow>はい。どうぞ。</slow>', '<slow>はい。</slow>', '<slow>どうぞ。</slow>'],
    ['今日は<soft>晴れ。寒いです。</soft>', '今日は<soft>晴れ。</soft>', '<soft>寒いです。</soft>'],
    ['はい。[shy] どうぞ。', 'はい。', '[shy] どうぞ。'],
    ['はい！ 次の方？', 'はい！', '次の方？'],
  ]) {
    const inputs: string[] = [];
    const remote = new RemoteTTS(base, undefined, custom, async (_, options) => {
      inputs.push(JSON.parse(options!.body as string).input);
      return inputs.length === 1 ? rejectVoice() : pcm([1, 0]);
    });
    await remote.synthesize(original, signal);
    assert.deepEqual(inputs, [original, first, second]);
  }
});

test('a CPU server requiring single sentences gets the complete longer sentence with all its commas', async () => {
  const first = 'はい。';
  const second = 'まずは、上のメニューから、設定画面を開いて、表示を選択し、一覧から日本語を選択してください。';
  const chunks = irodoriChunks(first + second);
  assert.deepEqual(chunks, [first + second]);
  const inputs: string[] = [];
  const remote = new RemoteTTS(base, undefined, custom, async (_, options) => {
    const { input } = JSON.parse(options!.body as string);
    inputs.push(input);
    return /。.+/u.test(input) ? rejectVoice() : pcm([inputs.length, 0]);
  });
  const audio = await remote.synthesize(chunks[0], signal);
  assert.deepEqual(inputs, [chunks[0], first, second]);
  assert.deepEqual([audio.readInt16LE(0), audio.readInt16LE(4)], [2, 3]);
});

test('sentence retries balance four unequal sentences within two splits and restore tags and quotes', async () => {
  const tag = (line: string) => '[shy] <soft><slow>' + line + '</slow></soft>';
  const rest = ['二？', '三！', '四。'];
  const count = 100 - tag('「！？」' + rest.join('')).length;
  const parts = ['「' + '𠮷'.repeat(count) + '！？」', ...rest];
  const original = tag(parts.join(''));
  assert.equal(Array.from(original).length, 100);
  const accepted = parts.map(tag);
  const inputs: string[] = [];
  const remote = new RemoteTTS(base, undefined, custom, async (_, options) => {
    const { input } = JSON.parse(options!.body as string);
    inputs.push(input);
    return accepted.includes(input) ? pcm([accepted.indexOf(input) + 1, 0]) : rejectVoice();
  });
  const heard: number[] = [];
  await remote.stream(original, signal, chunk => heard.push(chunk.readInt16LE()));
  assert.deepEqual(heard, [1, 2, 3, 4]);
  assert.equal(inputs.length, 7);
  assert.ok(inputs.every(input => input.isWellFormed() && Array.from(input).length <= 100));
});

test('a voice error never retries a single tagged sentence, punctuation alone or a registered voice', async () => {
  let calls = 0;
  const remote = new RemoteTTS(base, undefined, custom, async () => { calls++; return rejectVoice(); });
  for (const text of ['[calm] 晴れです。', '[calm] <soft>明日は、晴れです。</soft>', '[shy] 「聞こえる！？」', '[shy] ！？']) {
    await assert.rejects(remote.synthesize(text, signal));
  }
  await assert.rejects(remote.forVoice({ voice: 'voice2' }).synthesize('晴れです。寒いです。', signal));
  assert.equal(calls, 5);
});

test('voice and audio length errors share a single retry depth limit', async () => {
  const inputs: string[] = [];
  const remote = new RemoteTTS(base, undefined, custom, async (_, options) => {
    inputs.push(JSON.parse(options!.body as string).input);
    if (inputs.length === 1) return rejectVoice();
    return Response.json({ error: { code: 'audio_too_long' } }, { status: 400 });
  });
  await assert.rejects(remote.synthesize('[calm] 朝は晴れ、昼は雨、夜は曇りです。寒いです。', signal));
  assert.deepEqual(inputs, [
    '[calm] 朝は晴れ、昼は雨、夜は曇りです。寒いです。',
    '[calm] 朝は晴れ、昼は雨、夜は曇りです。',
    '[calm] 朝は晴れ、昼は雨、',
  ]);
});
