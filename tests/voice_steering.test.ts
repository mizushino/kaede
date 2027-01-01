import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { MessageOptions, Tool, ToolResultObject } from '@github/copilot-sdk';
import { type Client, VoiceChannel } from 'discord.js';
import { RequestCounter } from '../src/core/counter.js';
import type { IncomingMessage } from '../src/core/messages.js';
import { observeReplies } from '../src/discord/delivery.js';
import { DiscordMessenger } from '../src/discord/messenger.js';
import { CopilotAgent } from '../src/providers/copilot_agent.js';

function fixture(t: TestContext) {
  const env = process.env;
  process.env = { VOICE_ENABLED: '1', ENABLE_FUNCTION_TOOLS: '0', ENABLE_SCHEDULE_TOOLS: '0' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-steering-'));
  fs.writeFileSync(path.join(dir, 'config.json'), '{"language":"ja","replyStyle":"natural"}');
  fs.writeFileSync(path.join(dir, 'personality.md'), 'テスト');
  const counter = new RequestCounter(dir);
  const channel = Object.create(VoiceChannel.prototype);
  channel.sendTyping = async () => {};
  const posted: string[] = [];
  channel.send = async ({ content }: { content: string }) => {
    posted.push(content);
    return { id: '99', author: { id: '1', username: 'bot' } };
  };
  const client = { channels: { fetch: async () => channel } } as unknown as Client;
  const messenger = new DiscordMessenger(client, '2');
  const history: string[] = [];
  observeReplies(client, (_channel, _user, source) => history.push(source));
  const sent: MessageOptions[] = [];
  const steer = t.mock.fn(async (_options: MessageOptions) => String(sent.length));
  const events = new EventEmitter();
  function emit(type: string, data = {}, meta = {}) {
    const event = { type, data, ...meta };
    events.emit(type, event);
    events.emit('*', event);
  }
  function consume({ prompt, clientTurnId, mode }: MessageOptions) {
    emit('user.message', { content: prompt, clientTurnId, delivery: mode === 'immediate' ? 'steering' : 'idle' });
  }
  let sessionTools: Tool[];
  const sdk = {
    async getSessionMetadata() {},
    async createSession({ tools }: { tools: Tool[] }) {
      sessionTools = tools;
      return {
        on(name: string | (() => void), callback?: () => void) {
          const type = typeof name === 'string' ? name : '*';
          const listener = typeof name === 'string' ? callback! : name;
          events.on(type, listener);
          return () => events.off(type, listener);
        },
        async send(options: MessageOptions) {
          sent.push(options);
          // Steering may be consumed after the send RPC has returned.
          if (options.mode === 'immediate') return steer(options);
          consume(options);
          return String(sent.length);
        },
        async abort() {},
        async disconnect() { events.removeAllListeners(); },
      };
    },
  };
  t.mock.method(CopilotAgent.getClientManager(), 'getClient', async () => sdk);
  const agent = new CopilotAgent(messenger, dir, 'test', counter, undefined, 'shared');
  t.after(async () => {
    await agent.dispose();
    counter.flush();
    fs.rmSync(dir, { recursive: true, force: true });
    process.env = env;
  });
  const participant = new AbortController();
  const { signal } = participant;
  const spoken: string[] = [];
  const failed = t.mock.fn();
  function voice(id: string, content: string): IncomingMessage {
    return {
      id, channelId: '2', requesterId: '3', author: 'person', kind: 'voice', content,
      voice: { signal, failed, async speak(text) { spoken.push(id + ' ' + text); return true; } },
    };
  }
  async function invoke(toolName: string, args = {}) {
    const tool = sessionTools.find(tool => tool.name === toolName);
    assert.ok(tool?.handler, toolName);
    emit('tool.execution_start', { toolName, arguments: args });
    const result = await tool.handler(args, {} as never) as ToolResultObject;
    emit('tool.execution_complete', { success: result.resultType === 'success' });
    return result;
  }
  async function reply(content: string) {
    const result = await invoke('send_message', { channelId: messenger.channelId, content });
    assert.equal(result.resultType, 'success');
  }
  const prompts = () => sent.map(({ prompt }) => JSON.parse(prompt.split('\n', 1)[0])[0].content);
  const received = () => counter.getLogs().reduce((sum, entry) => sum + entry.recv, 0);
  const idle = async () => { emit('session.idle'); await setImmediate(); };
  return { agent, sent, prompts, received, consume, idle, voice, reply, history, spoken, posted, failed,
    participant, steer, emit, invoke, dir };
}

for (const medium of ['chat', 'voice']) {
  test('Copilot preserves the parent ' + medium + ' turn across child events and checkpoints', async t => {
    const f = fixture(t);
    const input = medium === 'voice' ? f.voice('10', '質問') :
      { id: '10', channelId: '2', requesterId: '3', author: 'person', content: '質問' };
    const turn = f.agent.processMessage(input, []);
    await setImmediate();
    const messenger = f.agent.messenger;
    const request = messenger.activeRequest!;
    const status = t.mock.method(messenger, 'setStatus');
    const stopTyping = t.mock.method(messenger, 'stopTyping');
    const failed = messenger.onToolFailure = t.mock.fn(() => {});
    f.emit('session.usage_info', { currentTokens: 20, tokenLimit: 100 });

    for (const meta of [{ checkpoint: true }, { agentId: 'child' }]) {
      f.emit('tool.execution_start', { toolName: 'read' }, meta);
      f.emit('tool.execution_complete', { success: false }, meta);
      f.emit('session.usage_info', { currentTokens: 99, tokenLimit: 100 }, meta);
      f.emit('session.error', { message: 'child failed' }, meta);
      f.emit('session.idle', {}, meta);
      await setImmediate();
      assert.equal(messenger.activeRequest, request);
      assert.equal(status.mock.callCount(), 0);
      assert.equal(stopTyping.mock.callCount(), 0);
      assert.equal((await f.agent.getContextUsage())?.totalTokens, 20);
      assert.equal(!!request.toolStarted, !!meta.agentId);
      assert.equal(failed.mock.callCount(), meta.agentId ? 1 : 0);
    }

    f.emit('tool.execution_start', { toolName: 'read' });
    assert.equal(status.mock.callCount(), 1);
    await f.reply('回答');
    await f.idle();
    await turn;
    assert.equal(messenger.activeRequest, undefined);
    assert.deepEqual(medium === 'voice' ? f.spoken : f.posted, [medium === 'voice' ? '10 回答' : '回答']);
  });
}

for (const alreadySpoke of [false, true]) {
  test('Copilot consumes voice steering before idle ' + (alreadySpoke ? 'after speaking' : 'while thinking'), async t => {
    const f = fixture(t);
    const first = f.agent.processMessage(f.voice('10', '明日の天気は？'), []);
    await setImmediate();
    assert.equal(f.sent.length, 1);
    if (alreadySpoke) await f.reply('明日は晴れです。');
    const prepare = t.mock.fn(async () => {});
    const second = f.agent.processMessage(f.voice('11', 'やっぱり今日。'), [], [], prepare);
    await setImmediate();
    assert.deepEqual(f.prompts(), ['明日の天気は？', 'やっぱり今日。']);
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(f.sent[1].mode, 'immediate');
    assert.ok(f.sent[1].clientTurnId);
    assert.deepEqual(JSON.parse(f.sent[1].prompt.split('\n', 1)[0]), [{
      channelId: '2', kind: 'voice', author: 'person', username: 'person', userId: '3', content: 'やっぱり今日。',
    }]);
    assert.equal(f.agent.messenger.activeRequest?.voice?.sourceId, '10');
    f.consume(f.sent[1]);
    await f.reply('今日は雨です。');
    await f.idle();
    assert.deepEqual(f.prompts(), ['明日の天気は？', 'やっぱり今日。']);
    assert.equal(f.agent.messenger.activeRequest, undefined);
    await Promise.all([first, second]);
    assert.deepEqual(f.spoken, alreadySpoke ? ['10 明日は晴れです。', '11 今日は雨です。'] : ['11 今日は雨です。']);
    assert.deepEqual(f.history, alreadySpoke ? ['10', '11'] : ['11']);

    const next = f.agent.processMessage(f.voice('12', '気温は？'), []);
    await setImmediate();
    assert.deepEqual(f.prompts(), ['明日の天気は？', 'やっぱり今日。', '気温は？']);
    assert.notEqual(f.sent[2].mode, 'immediate');
    f.consume(f.sent[1]); // An old event cannot redirect the next turn.
    await f.reply('二十度です。');
    await f.idle();
    await next;
    assert.equal(f.history.at(-1), '12');
    assert.equal(f.received(), 3);
    assert.equal(f.failed.mock.callCount(), 0);
    assert.deepEqual(f.posted, []);
  });
}

test('Copilot can queue a continuation for the latest voice input without interrupting playback', async t => {
  const f = fixture(t);
  const a = f.voice('10', '今日の予定は？'), b = f.voice('11', 'そのあとに明日の分も。');
  const playback = Promise.withResolvers<boolean>();
  a.voice!.speak = () => playback.promise;
  const speak = b.voice!.speak = t.mock.fn(async () => { await playback.promise; return true; });
  const first = f.agent.processMessage(a, []);
  await setImmediate();
  await f.reply('今日は会議です。');
  const second = f.agent.processMessage(b, []);
  await setImmediate();
  f.consume(f.sent[1]);
  const result = await f.invoke('send_message', { channelId: '2', content: '明日は休みです。', interrupt: false });
  assert.equal(result.resultType, 'success');
  assert.equal(JSON.parse(result.textResultForLlm).voiceQueued, true);
  assert.deepEqual(speak.mock.calls[0].arguments, ['明日は休みです。', 'continuation']);
  await f.idle();
  await Promise.all([first, second]);
  assert.deepEqual(f.history, []);
  playback.resolve(true);
  await setImmediate();
  assert.deepEqual(f.history, ['10', '11']);
  assert.deepEqual(f.posted, []);
});

test('Copilot can stop playback after steering without a reply, then answer a later question', async t => {
  const f = fixture(t);
  const a = f.voice('10', '説明して。'), b = f.voice('11', 'もう止めて。');
  const playback = Promise.withResolvers<boolean>();
  a.voice!.speak = () => playback.promise;
  const stop = b.voice!.stopSpeaking = t.mock.fn(() => { playback.resolve(false); return true; });
  const silent = b.voice!.silent = t.mock.fn(() => {});
  const first = f.agent.processMessage(a, []);
  await setImmediate();
  await f.reply('詳しく説明します。');
  const second = f.agent.processMessage(b, []);
  await setImmediate();
  f.consume(f.sent[1]);
  const result = await f.invoke('stop_speaking');
  assert.equal(result.resultType, 'success');
  assert.deepEqual(JSON.parse(result.textResultForLlm), { success: true, stopped: true });
  await f.idle();
  await Promise.all([first, second]);
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(silent.mock.callCount(), 0);
  assert.equal(f.failed.mock.callCount(), 0);
  assert.deepEqual(f.spoken, []);
  assert.deepEqual(f.history, []);
  assert.equal((await f.invoke('stop_speaking')).resultType, 'failure');
  assert.equal(stop.mock.callCount(), 1);

  const next = f.agent.processMessage(f.voice('12', '何時？'), []);
  await setImmediate();
  await f.reply('三時です。');
  await f.idle();
  await next;
  assert.deepEqual(f.spoken, ['12 三時です。']);
  assert.deepEqual(f.history, ['12']);
  assert.deepEqual(f.posted, []);
});

test('stopping while idle reports stopped false and allows a later input to finish silently', async t => {
  const f = fixture(t);
  const a = f.voice('10', 'ストップ。'), b = f.voice('11', 'うん。');
  a.voice!.stopSpeaking = () => false;
  const silent = b.voice!.silent = t.mock.fn(() => {});
  const first = f.agent.processMessage(a, []);
  await setImmediate();
  const result = await f.invoke('stop_speaking');
  assert.equal(result.resultType, 'success');
  assert.deepEqual(JSON.parse(result.textResultForLlm), { success: true, stopped: false });
  const second = f.agent.processMessage(b, []);
  await setImmediate();
  f.consume(f.sent[1]);
  await f.idle();
  await Promise.all([first, second]);
  assert.equal(silent.mock.callCount(), 1);
  assert.equal(f.failed.mock.callCount(), 0);
  assert.deepEqual(f.history, []);
  assert.deepEqual(f.spoken, []);
});

test('a text turn sharing the Copilot session cannot stop the previous voice reply', async t => {
  const f = fixture(t);
  const a = f.voice('10', '説明して。');
  const playback = Promise.withResolvers<boolean>();
  a.voice!.speak = () => playback.promise;
  const stop = a.voice!.stopSpeaking = t.mock.fn(() => true);
  const first = f.agent.processMessage(a, []);
  await setImmediate();
  await f.reply('説明します。');
  await f.idle();
  await first;
  const typed = f.agent.processMessage({ id: '11', channelId: '2', requesterId: '3', author: 'person', content: '止めて' }, []);
  await setImmediate();
  assert.equal((await f.invoke('stop_speaking')).resultType, 'failure');
  assert.equal(stop.mock.callCount(), 0);
  await f.reply('通話で話しかけてください。');
  playback.resolve(true);
  await f.idle();
  await typed;
  assert.deepEqual(f.history, ['10']);
  assert.deepEqual(f.posted, ['通話で話しかけてください。']);
});

test('successive voice corrections stay in the same turn and only the latest receives the reply', async t => {
  const f = fixture(t);
  const turns = [f.agent.processMessage(f.voice('10', '月曜'), [])];
  await setImmediate();
  for (const [id, content] of [['11', '火曜'], ['12', '水曜']]) {
    turns.push(f.agent.processMessage(f.voice(id, content), []));
    await setImmediate();
    const options = f.sent.at(-1)!;
    assert.equal(options.mode, 'immediate');
    assert.ok(options.clientTurnId);
    f.consume(options);
  }
  assert.notEqual(f.sent[1].clientTurnId, f.sent[2].clientTurnId);
  f.consume(f.sent[1]); // A duplicate event must not restore the superseded input.
  await f.reply('水曜ですね。');
  await f.idle();
  assert.deepEqual(f.prompts(), ['月曜', '火曜', '水曜']);
  await Promise.all(turns);
  assert.deepEqual(f.spoken, ['12 水曜ですね。']);
  assert.deepEqual(f.history, ['12']);
  assert.equal(f.received(), 3);
});

for (const mismatch of ['speaker', 'channel', 'participant signal', 'model', 'effort', 'text after voice', 'voice after text']) {
  test('Copilot preserves FIFO for ' + mismatch, async t => {
    const f = fixture(t);
    const first = f.voice('10', 'A'), second = f.voice('11', 'B');
    if (mismatch === 'speaker') second.requesterId = '4';
    if (mismatch === 'channel') second.channelId = '5';
    if (mismatch === 'participant signal') second.voice!.signal = new AbortController().signal;
    if (mismatch === 'model') second.model = 'another';
    if (mismatch === 'text after voice') { delete second.kind; delete second.voice; }
    if (mismatch === 'voice after text') { delete first.kind; delete first.voice; }
    const third = first.voice ? f.voice('12', 'C') : { ...first, id: '12', content: 'C' };
    const initial = f.agent.processMessage(first, []);
    await setImmediate();
    const effort = f.agent.reasoningEffort;
    if (mismatch === 'effort') await f.agent.setModel('test', effort === 'low' ? 'high' : 'low');
    const queued = f.agent.processMessage(second, []);
    if (mismatch === 'effort') await f.agent.setModel('test', effort);
    // C would match A, but must never overtake B.
    const last = f.agent.processMessage(third, []);
    for (const content of ['A', 'B', 'C']) {
      await setImmediate();
      assert.equal(f.prompts().at(-1), content);
      assert.notEqual(f.sent.at(-1)?.mode, 'immediate');
      await f.reply(content);
      await f.idle();
    }
    await Promise.all([initial, queued, last]);
    assert.deepEqual(f.prompts(), ['A', 'B', 'C']);
    assert.equal(f.received(), 3);
    const inputs = [first, second, third];
    assert.deepEqual(f.posted, inputs.filter(m => !m.voice).map(m => m.content));
    assert.deepEqual(f.history, inputs.filter(m => m.voice).map(m => m.id));
    assert.equal(f.failed.mock.callCount(), 0);
  });
}

test('an idle racing an immediate send cannot release the session to another speaker', async t => {
  const f = fixture(t);
  const first = f.agent.processMessage(f.voice('10', 'A'), []);
  await setImmediate();
  const late = Promise.withResolvers<string>();
  f.steer.mock.mockImplementationOnce(() => late.promise);
  const second = f.agent.processMessage(f.voice('11', 'B'), []);
  const third = f.agent.processMessage({ ...f.voice('12', 'C'), requesterId: '4' }, []);
  await f.idle();
  assert.deepEqual(f.prompts(), ['A', 'B']);
  assert.equal(f.agent.messenger.activeRequest?.voice?.sourceId, '10');
  f.emit('user.message', { clientTurnId: f.sent[1].clientTurnId, delivery: 'queued' });
  late.reject(new Error('lost acknowledgement'));
  await f.reply('B');
  await f.idle();
  assert.deepEqual(f.prompts(), ['A', 'B', 'C']);
  await f.reply('C');
  await f.idle();
  await Promise.all([first, second, third]);
  assert.deepEqual(f.history, ['11', '12']);
  assert.equal(f.received(), 3);
});

test('a rejected immediate send falls back once without running preparation twice', async t => {
  const f = fixture(t);
  f.steer.mock.mockImplementationOnce(async () => { throw new Error('not accepted'); });
  const first = f.agent.processMessage(f.voice('10', 'A'), []);
  await setImmediate();
  const prepare = t.mock.fn(async () => {});
  const second = f.agent.processMessage(f.voice('11', 'B'), [], [], prepare);
  await setImmediate();
  assert.deepEqual(f.prompts(), ['A', 'B']);
  await f.idle();
  assert.deepEqual(f.prompts(), ['A', 'B', 'B']);
  assert.notEqual(f.sent[2].mode, 'immediate');
  await f.reply('B');
  await f.idle();
  await Promise.all([first, second]);
  assert.equal(prepare.mock.callCount(), 1);
  assert.equal(f.received(), 2);
  assert.deepEqual(f.history, ['11']);
});

test('only completed playback uses its original source after the next input is consumed', async t => {
  const f = fixture(t);
  const playback = Promise.withResolvers<boolean>();
  const a = f.voice('10', 'A'), b = f.voice('11', 'B');
  a.voice!.speak = () => playback.promise;
  const silent = b.voice!.silent = t.mock.fn(() => {});
  const first = f.agent.processMessage(a, []);
  await setImmediate();
  await f.reply('A');
  const second = f.agent.processMessage(b, []);
  await setImmediate();
  f.consume(f.sent[1]);
  await f.idle();
  await Promise.all([first, second]);
  assert.equal(silent.mock.callCount(), 1);
  assert.deepEqual(f.history, []);
  playback.resolve(true);
  await setImmediate();
  assert.deepEqual(f.history, ['10']);
});

test('several immediate sends may be accepted before any is consumed', async t => {
  const f = fixture(t);
  const a = f.agent.processMessage(f.voice('10', 'A'), []);
  await setImmediate();
  const b = f.agent.processMessage(f.voice('11', 'B'), []);
  const c = f.agent.processMessage(f.voice('12', 'C'), []);
  await setImmediate();
  assert.deepEqual(f.sent.map(o => o.mode), [undefined, 'immediate', 'immediate']);
  f.consume(f.sent[1]);
  f.consume(f.sent[2]);
  await f.reply('C');
  await f.idle();
  await Promise.all([a, b, c]);
  assert.equal(f.received(), 3);
  assert.deepEqual(f.history, ['12']);
});

test('an additional utterance cannot bypass a pending confirmation or a change to session instructions', async t => {
  const f = fixture(t);
  const a = f.agent.processMessage(f.voice('10', 'A'), []);
  await setImmediate();
  const resume = f.agent.messenger.pauseForInput!();
  const b = f.agent.processMessage(f.voice('11', 'B'), []);
  await setImmediate();
  assert.deepEqual(f.prompts(), ['A']);
  resume();
  await f.idle();
  assert.notEqual(f.sent[1].mode, 'immediate');
  fs.writeFileSync(path.join(f.dir, 'personality.md'), '新しい設定');
  const c = f.agent.processMessage(f.voice('12', 'C'), []);
  await setImmediate();
  assert.deepEqual(f.prompts(), ['A', 'B']);
  await f.idle();
  assert.notEqual(f.sent[2].mode, 'immediate');
  await f.idle();
  await Promise.all([a, b, c]);
  assert.equal(f.received(), 3);
});

test('leaving during preparation cannot send the additional transcript to a later session', async t => {
  const f = fixture(t);
  const a = f.agent.processMessage(f.voice('10', 'A'), []);
  await setImmediate();
  const prepare = Promise.withResolvers<void>();
  const b = f.agent.processMessage(f.voice('11', 'B'), [], [], () => prepare.promise);
  await setImmediate();
  f.participant.abort();
  prepare.resolve();
  await Promise.all([a, b]);
  assert.deepEqual(f.prompts(), ['A']);
  assert.equal(f.failed.mock.callCount(), 0);
  assert.equal(f.agent.messenger.activeRequest, undefined);
});

test('idle during preparation leaves the transcript for the next turn with its preparation intact', async t => {
  const f = fixture(t);
  const a = f.agent.processMessage(f.voice('10', 'A'), []);
  await setImmediate();
  const ready = Promise.withResolvers<void>();
  const prepare = t.mock.fn(() => ready.promise);
  const b = f.agent.processMessage(f.voice('11', 'B'), [], [], prepare);
  await setImmediate();
  await f.idle();
  assert.deepEqual(f.prompts(), ['A']);
  ready.resolve();
  await setImmediate();
  assert.deepEqual(f.prompts(), ['A', 'B']);
  assert.notEqual(f.sent[1].mode, 'immediate');
  assert.equal(prepare.mock.callCount(), 1);
  await f.idle();
  await Promise.all([a, b]);
});

test('input queued across idle is steered as soon as Copilot takes the preceding input', async t => {
  const f = fixture(t);
  const a = f.agent.processMessage(f.voice('10', 'A'), []);
  await setImmediate();
  const b = f.agent.processMessage(f.voice('11', 'B'), []);
  await f.idle();
  const c = f.agent.processMessage(f.voice('12', 'C'), []);
  f.emit('session.error', { message: 'subagent failed' }, { agentId: 'child' });
  f.emit('user.message', { clientTurnId: f.sent[1].clientTurnId }, { checkpoint: true });
  await setImmediate();
  assert.equal(f.agent.messenger.activeRequest?.voice?.sourceId, '10');
  assert.deepEqual(f.prompts(), ['A', 'B']);
  f.consume(f.sent[1]);
  await setImmediate();
  assert.equal(f.sent[2].mode, 'immediate');
  f.consume(f.sent[2]);
  await f.reply('C');
  await f.idle();
  await Promise.all([a, b, c]);
  assert.deepEqual(f.history, ['12']);
});

test('an early policy warning finishes a blocked correction without replay or waiting for user.message', async t => {
  const f = fixture(t);
  const a = f.agent.processMessage(f.voice('10', 'A'), []);
  await setImmediate();
  f.steer.mock.mockImplementationOnce(async () => {
    f.emit('session.warning', { warningType: 'policy_blocked', originatingMessageId: 'blocked' });
    return 'blocked';
  });
  const b = f.agent.processMessage(f.voice('11', 'B'), []);
  await f.reply('A');
  await f.idle();
  assert.equal(f.agent.messenger.activeRequest, undefined);
  await Promise.all([a, b]);
  assert.deepEqual(f.prompts(), ['A', 'B']);
  assert.deepEqual(f.history, ['10']);
  assert.equal(f.failed.mock.callCount(), 1);
});

test('a session error with an outstanding correction never retries the original prompt alone', async t => {
  const f = fixture(t);
  const a = f.agent.processMessage(f.voice('10', 'A'), []);
  await setImmediate();
  const b = f.agent.processMessage(f.voice('11', 'B'), []);
  await setImmediate();
  f.emit('session.error', { message: 'No tool output found for function call' });
  await Promise.all([a, b]);
  assert.deepEqual(f.prompts(), ['A', 'B']);
  assert.equal(f.failed.mock.callCount(), 2);
  assert.deepEqual(f.posted, []);
});

test('leaving after a send prevents pending or late events from reviving the cancelled voice turn', async t => {
  const f = fixture(t);
  const a = f.agent.processMessage(f.voice('10', 'A'), []);
  await setImmediate();
  const b = f.agent.processMessage(f.voice('11', 'B'), []);
  await setImmediate();
  f.participant.abort();
  await Promise.all([a, b]);
  f.consume(f.sent[1]);
  assert.equal(f.agent.messenger.activeRequest, undefined);
  assert.deepEqual(f.prompts(), ['A', 'B']);
  assert.equal(f.failed.mock.callCount(), 0);
  assert.deepEqual(f.spoken, []);
});
