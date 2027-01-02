import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { RequestCounter } from '../src/core/counter.js';
import type { IncomingMessage, QueuedMessage } from '../src/core/messages.js';
import type { Messenger } from '../src/core/messenger.js';
import type { ActiveRequest } from '../src/core/queue_state.js';
import { CodexAgent } from '../src/providers/codex_agent.js';
import { listenForCodexInput } from '../src/providers/codex_steering.js';

for (const mode of ['text', 'voice', 'multiple', 'late', 'conflict', 'nonSteerable', 'disconnect', 'internalError', 'denied']) {
  test('Codex app-server steering through the Discord agent: ' + mode, { timeout: 8000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-codex-steer-'));
    const cli = path.join(root, 'peer.mjs');
    const fixture = fs.readFileSync(new URL('./fixtures/codex-steer.mjs', import.meta.url), 'utf8');
    fs.writeFileSync(cli, '#!' + process.execPath + '\n' + fixture, { mode: 0o700 });
    const previous = process.env;
    process.env = { CODEX_PATH: cli, CONFIG_DIR: root, TEMPORARY_DIR: path.join(root, 'state'),
      VOICE_ENABLED: '1', FIXTURE_STEER: mode };
    const counter = new RequestCounter(root);
    const errors: string[] = [];
    const messenger = {
      channelId: 'channel', setActiveChannel() {}, startTyping() {}, stopTyping() {}, setStatus(status: string) {
        // Stand in for Discord acknowledging the fixture's send_message.
        if (status.includes('send_message')) messenger.activeRequest!.meter.sentMessages();
      }, clearStatus() {},
      setIdle() {}, dispose() {}, async sendError(msg: string) { errors.push(msg); },
    } as unknown as Messenger;
    const agent = new CodexAgent(messenger, root, 'model', counter, undefined, 'session');
    t.after(async () => {
      await agent.dispose();
      counter.flush();
      process.env = previous;
      fs.rmSync(root, { recursive: true, force: true });
    });
    const voice = mode !== 'text';
    const signal = new AbortController().signal;
    const silent: string[] = [];
    const failed: string[] = [];
    function input(id: string, content: string): IncomingMessage {
      return { channelId: 'channel', requesterId: 'alice', author: 'Alice', id, content,
        ...(id === '1' && { slashCommand: async () => ({ message: 'ok' }) }),
        ...(voice && { kind: 'voice', voice: { signal, speak() {}, silent: () => silent.push(id), failed: () => failed.push(id) } }) };
    }
    const first = agent.processMessage(input('1', '明日の天気は？'), []);
    const prepare = t.mock.fn(async () => {});
    const second = agent.processMessage(input('2', 'やっぱり今日'), [], [], prepare);
    const third = mode === 'multiple' ? agent.processMessage(input('3', '東京で'), []) : undefined;
    await Promise.all([first, second, third]);
    const calls = fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
    const sent = calls.filter(c => c.content);
    const system = calls.find(c => c.method === 'thread/start').instructions;
    assert.match(system, /slash_command.*\/voice join/);
    assert.match(system, /Irodori-TTS v5/);
    assert.doesNotMatch(system, /Alice|明日の天気|やっぱり今日/);
    for (const c of sent) {
      assert.doesNotMatch(c.prompt, /slash_command|Irodori-TTS v5|Reply only via send_message|web_fetch/);
      assert.equal(c.prompt.includes('slashCommandAvailable'), c === sent[0]);
    }
    assert.equal(prepare.mock.callCount(), 1);
    assert.deepEqual(sent.slice(0, 2).map(c => [c.method, c.content]), [
      ['turn/start', ['明日の天気は？']], ['turn/steer', ['やっぱり今日']],
    ]);
    assert.equal(sent[1].expected, 'turn-1');
    const unconfirmed = ['disconnect', 'internalError', 'denied'].includes(mode);
    if (['late', 'conflict', 'nonSteerable'].includes(mode)) {
      assert.deepEqual(sent.slice(2).map(c => [c.method, c.content]), [['turn/start', ['やっぱり今日']]]);
      assert.deepEqual(silent, ['1', '2']);
    } else if (mode === 'multiple') {
      assert.deepEqual(sent.slice(2).map(c => [c.method, c.expected, c.content]), [['turn/steer', 'turn-1', ['東京で']]]);
      assert.deepEqual(silent, ['3']);
    } else {
      assert.equal(sent.length, 2);
      if (mode === 'voice') assert.deepEqual(silent, ['2']);
      if (unconfirmed) assert.ok(failed.includes('2'));
    }
    assert.deepEqual(errors, []);
    if (!unconfirmed) {
      assert.equal(counter.getLogs().reduce((n, e) => n + e.recv, 0), mode === 'multiple' ? 3 : 2);
    }
  });
}

test('steering preserves queue order, conversation boundaries and attachment preparation', async () => {
  const signal = new AbortController().signal;
  const r = { channelId: '2', requesterId: '3', model: 'm', effort: 'low', kind: 'voice', voice: { signal },
    queue: [], meter: { sent: 0 } } as unknown as ActiveRequest;
  const input = (): QueuedMessage => ({
    model: 'm', effort: 'low', attachments: [], files: [],
    message: { channelId: '2', requesterId: '3', author: 'speaker', id: '1', content: '追加',
      kind: 'voice', voice: { signal, speak() {}, failed() {} } },
  });
  for (const change of [
    (x: QueuedMessage) => { x.message.requesterId = 'other'; },
    (x: QueuedMessage) => { x.message.channelId = 'other'; },
    (x: QueuedMessage) => { x.message.voice!.signal = new AbortController().signal; },
    (x: QueuedMessage) => { x.model = 'other'; },
    (x: QueuedMessage) => { x.effort = 'high'; },
    (x: QueuedMessage) => { x.message.kind = undefined; },
    (x: QueuedMessage) => { x.prepare = async () => { x.files.push('prepared.txt'); return async () => {}; }; },
  ]) {
    const a = input(), b = input();
    change(a);
    r.queue = [a, b];
    let sent = 0;
    const stop = listenForCodexInput(r, () => 'follow-up', async () => { sent++; return true; });
    await setImmediate();
    stop();
    assert.equal(sent, 0);
    assert.deepEqual(r.queue, [a, b]);
  }
});
