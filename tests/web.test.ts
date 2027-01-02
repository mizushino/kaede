import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { webServer } from '../src/web/server.js';
import { conversation, type Conversation } from '../src/web/conversation.js';

const timing = { release: 'timed' as const, moves: [], holdMs: 1000, returnMs: 900 };

async function fixture(t: TestContext, reply?: Conversation['reply']) {
  const origins = new Set<string>();
  const heard: string[] = [];
  const server = webServer({
    origins, assets: new Map(), model: Buffer.from('example-glb'), invite: 'CAFEBABE',
    conversation: {
      reply: reply ?? (async (turns, question) => ({
        answer: turns.length + ' ' + question, speech: '[calm] こんにちは',
      })),
      voice: {
        listen: async pcm => String(pcm.length),
        async *speak(text) { heard.push(text); yield Buffer.alloc(20); yield Buffer.alloc(14); },
        close() {},
      },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = 'http://127.0.0.1:' + addr.port;
  origins.add(origin);
  function post(route: string, data: object = {}, cookie = '', from = origin) {
    return fetch(origin + '/api/' + route, {
      method: 'POST', body: Buffer.isBuffer(data) ? data : JSON.stringify(data),
      headers: { origin: from, cookie, 'content-type': Buffer.isBuffer(data) ? 'application/octet-stream' : 'application/json' },
    });
  }
  async function enter() {
    const result = await post('join', { code: 'cafe-babe' });
    assert.equal(result.status, 200);
    const entry = result.headers.get('set-cookie')!;
    assert.match(entry, /HttpOnly; Path=\/; SameSite=Strict/);
    return entry.split(';')[0];
  }
  return { get: (name: string, cookie = '') => fetch(origin + name, { headers: { cookie } }), post, enter, heard };
}

test('Web access checks the invitation, origin, session and exact asset path', async t => {
  const { get, post, enter } = await fixture(t);
  assert.equal((await get('/wakaba.glb')).status, 401);
  for (const route of ['state', 'audio', 'transcribe', 'chat', 'clear', 'logout']) {
    assert.equal((await post(route)).status, 401);
  }
  assert.equal((await post('join', { code: 'wrong' })).status, 401);
  assert.equal((await post('join', { code: 'CAFEBABE' }, '', 'https://another.example')).status, 403);
  const cookie = await enter();
  const file = await get('/wakaba.glb', cookie);
  assert.equal(file.headers.get('cache-control'), 'private, no-store');
  assert.equal(await file.text(), 'example-glb');
  for (const route of ['/.env', '/invite.json', '/model/web/index.html', '/wakaba.glb?x=1']) {
    assert.equal((await get(route, cookie)).status, 404);
  }
  assert.equal((await post('logout', {}, cookie)).status, 200);
  assert.equal((await get('/wakaba.glb', cookie)).status, 401);
});

test('Web history, voice clips and deletion stay in one browser session', async t => {
  const { post, enter, heard } = await fixture(t);
  const a = await enter(), b = await enter();
  const ask = (cookie: string) => post('chat', { question: 'こんにちは', voice: true }, cookie);
  const turn = await (await ask(a)).json() as { id: string; answer: string };
  assert.equal(turn.answer, '0 こんにちは');
  assert.ok(!('speech' in turn));
  assert.equal((await post('audio', { id: turn.id }, b)).status, 404);
  assert.equal((await post('audio', { id: turn.id, text: 'override' }, a)).status, 400);
  const pcm = await post('audio', { id: turn.id }, a);
  assert.equal((await pcm.arrayBuffer()).byteLength, 34);
  assert.deepEqual(heard, ['[calm] こんにちは']);
  assert.deepEqual((await (await post('state', {}, b)).json() as any).turns, []);
  assert.equal((await (await ask(a)).json() as any).answer, '1 こんにちは');
  await post('clear', {}, a);
  assert.equal((await post('audio', { id: turn.id }, a)).status, 404);
  assert.equal((await (await ask(a)).json() as any).answer, '0 こんにちは');
  assert.equal((await post('transcribe', Buffer.alloc(3201), a)).status, 400);
  assert.equal((await post('transcribe', Buffer.alloc(640002), a)).status, 413);
  assert.deepEqual(await (await post('transcribe', Buffer.alloc(3200), a)).json(), { text: '3200' });
});

test('Web rejects oversized input and cancels in-flight messages when clearing', async t => {
  const started = Promise.withResolvers<void>();
  const { post, enter } = await fixture(t, async (_turns, _question, _, signal) => {
    started.resolve();
    await once(signal, 'abort');
    return { answer: 'discard', speech: 'discard' };
  });
  const cookie = await enter();
  const ask = (question: string) => post('chat', { question, voice: false }, cookie);
  assert.equal((await ask('a'.repeat(1501))).status, 400);
  const pending = ask('hello');
  await started.promise;
  assert.equal((await ask('duplicate')).status, 429);
  assert.equal((await post('clear', {}, cookie)).status, 200);
  assert.equal((await pending).status, 502);
  assert.deepEqual((await (await post('state', {}, cookie)).json() as any).turns, []);
});

test('Web returns the gesture for replay but passes only speech to the synthesizer', async t => {
  const motion = { ...timing, durationMs: 1250, tracks: [{ part: 'nod' as const, values: [40, -10, 25] }] };
  const { post, enter, heard } = await fixture(t, async () => ({
    answer: 'うん！', speech: '[cheerful] うん！', motion,
  }));
  const cookie = await enter();
  const turn = await (await post('chat', { question: 'うなずいて', voice: true }, cookie)).json() as any;
  assert.deepEqual(turn.motion, motion);
  assert.equal(turn.answer, 'うん！');
  assert.ok(!('speech' in turn));
  const state = await (await post('state', {}, cookie)).json() as any;
  assert.deepEqual(state.turns, [turn]);
  await (await post('audio', { id: turn.id }, cookie)).arrayBuffer();
  assert.deepEqual(heard, ['[cheerful] うん！']);
  assert.equal((await post('chat', { question: 'はい', voice: false, motion }, cookie)).status, 400);
});

test('Web refreshes the character without passing any Discord content or tools to the model', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-conversation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ language: 'ja', replyStyle: 'natural' }));
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '## 会話の方針\nprivate-chat');
  const env = { WORKSPACE_DIR: dir, AGENT_MODEL: 'test', CODEX_API_KEY: 'test', DISCORD_BOT_TOKEN: 'private-token' };
  let name: string;
  const assistant = conversation(env, async (_url, options) => {
    const body = JSON.parse(String(options?.body));
    assert.ok(body.instructions.includes(name));
    assert.doesNotMatch(JSON.stringify(options), /private-chat|private-token/);
    assert.equal(body.store, false);
    assert.deepEqual(body.tools, []);
    assert.equal(body.text.format.type, 'json_schema');
    assert.equal(body.text.format.strict, true);
    return Response.json({ status: 'completed', output: [{
      type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
        reply: '[calm] わかばです。', motion: { ...timing, durationMs: 1200, tracks: [] },
      }) }],
    }] });
  });
  for (name of ['original', 'changed']) {
    fs.writeFileSync(path.join(dir, 'personality.md'), name);
    const turn = await assistant.reply([], '名前は？', true, new AbortController().signal);
    assert.equal(turn.answer, 'わかばです。');
    assert.equal(turn.speech, '[calm] わかばです。');
    assert.deepEqual(turn.motion, { ...timing, durationMs: 1200, tracks: [] });
  }
});

test('Web can vary the last motion without carrying earlier tracks or speech tags into a follow-up', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-motion-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ language: 'ja', replyStyle: 'natural' }));
  fs.writeFileSync(path.join(dir, 'personality.md'), 'わかば');
  const motion = { ...timing, durationMs: 1500, tracks: [{ part: 'raiseL' as const, values: [65, 70] }] };
  const prior = {
    id: 'previous', time: 0, question: '左手を上げて', answer: 'はい！', speech: '[happy] はい！', motion,
  };
  const assistant = conversation({ WORKSPACE_DIR: dir, AGENT_MODEL: 'test' }, async (_url, options) => {
    const { input } = JSON.parse(String(options?.body));
    assert.equal(input[1].content, prior.answer);
    assert.deepEqual(JSON.parse(input[3].content), { reply: prior.answer, motion });
    assert.equal(input[4].content, '今度は逆の手で');
    assert.ok(!JSON.stringify(input).includes('[happy]'));
    return Response.json({ status: 'completed', output: [{
      type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
        reply: '右手だね！', motion: { ...timing, durationMs: 1600, tracks: [{ part: 'raiseR', values: [65, 70] }] },
      }) }],
    }] });
  });
  const result = await assistant.reply([{ ...prior, id: 'older' }, prior], '今度は逆の手で', false, new AbortController().signal);
  assert.equal(result.answer, '右手だね！');
  assert.equal(result.speech, result.answer);
  assert.equal(result.motion?.tracks[0].part, 'raiseR');
});
