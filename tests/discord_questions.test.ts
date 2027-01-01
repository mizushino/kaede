import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { type ActionRowBuilder, type ButtonBuilder, type Client, type Message, MessageType, TextChannel, VoiceChannel } from 'discord.js';
import type { CopilotSession } from '@github/copilot-sdk';
import { CopilotCodeProvider, type CopilotProviderContext } from '../src/providers/copilot.js';
import { elicit, type ElicitationSchemaProperty } from '../src/providers/elicitation.js';
import { bindMcpQueue } from '../src/core/queue_state.js';
import { type MessageContext, receive } from '../src/discord/messages.js';
import { DiscordMessenger } from '../src/discord/messenger.js';
import { askDiscordQuestion, consumeQuestionReply, consumeVoiceAnswer } from '../src/discord/questions.js';
import { askUser } from '../src/mcp/questions.js';

function fixture(t: TestContext, prototype: TextChannel | VoiceChannel = TextChannel.prototype) {
  const original = process.env;
  process.env = { ...original, USER_RESPONSE_TIMEOUT_MS: '1000', BOT_ADMIN_IDS: '999' };
  t.after(() => { process.env = original; });
  const sent = new EventEmitter();
  const collectors = new Map<string, EventEmitter>();
  const channel = Object.create(prototype);
  type Rows = ActionRowBuilder<ButtonBuilder>[];
  type Payload = { content: string; allowedMentions: { parse: string[] }; files?: { name: string; attachment: Buffer }[]; components?: Rows };
  const posts: Payload[] = [], edits: Payload[] = [];
  let rows: Rows = [];
  let press: (id: string, bot: boolean, customId: string) => void;
  const pageUpdate = t.mock.fn(async () => {});
  let id = 0;
  channel.send = async (payload: Payload) => {
    posts.push(payload);
    rows = payload.components ?? [];
    const collector = new EventEmitter();
    const messageId = String(++id);
    collectors.set(messageId, collector);
    const stop = () => { if (collectors.delete(messageId)) collector.emit('end'); };
    const message = {
      id: messageId, reactions: { async removeAll() {} }, async edit(edit: Payload) { edits.push(edit); }, async react() {},
      createMessageComponentCollector({ filter }: { filter: (button: unknown) => boolean }) {
        return { stop, once: collector.once.bind(collector), on(_event: string, collect: (button: unknown) => void) {
          press = (id, bot, customId) => {
            const button = {
              user: { id, bot }, customId, async deferUpdate() {},
              async update({ components }: { components: Rows }) { await pageUpdate(); rows = components; },
            };
            if (collectors.has(messageId) && filter(button)) collect(button);
          };
        } };
      },
      createReactionCollector({ filter }: {filter: (...args: unknown[]) => boolean}) {
        return { stop, once: collector.once.bind(collector), on(_event: string, collect: (reaction: unknown) => void) {
          react = (userId, name, bot = false) => {
            const reaction = { emoji: { name } };
            if (collectors.has(messageId) && filter(reaction, { id: userId, bot })) collect(reaction);
          };
        } };
      },
    };
    sent.emit('question', message.id);
    return message;
  };
  let react: (user: string, name: string, bot?: boolean) => void;
  const client = { channels: { async fetch() { return channel; } } } as unknown as Client;
  const messenger = new DiscordMessenger(client, '100');
  messenger.requesterId = '101';
  return {
    client, messenger, posts, edits, react: (user: string, name: string, bot?: boolean) => react(user, name, bot),
    pageUpdate,
    remove(id: string) { collectors.get(id)!.emit('end', new Map(), 'messageDelete'); },
    async click(label: string, user = '999', bot = false) {
      const buttons = rows.flatMap(row => row.toJSON().components);
      const button = buttons.find(b => b.label === label);
      assert.ok(button && 'custom_id' in button, label);
      press(user, bot, button.custom_id);
      await setImmediate();
    },
    async prompt() {
      const [id] = await once(sent, 'question');
      await setImmediate();
      return id as string;
    },
  };
}

function reply(id: string, content: string, user = '101', bot = false) {
  return {
    id: 'message', channelId: '100', type: MessageType.Reply, reference: { messageId: id },
    author: { id: user, bot }, content, attachments: new Map(),
  } as unknown as Message;
}

function post(content: string, user = '101') {
  return { ...reply('', content, user), type: MessageType.Default, reference: null } as Message;
}

test('voice channel chat keeps requester-only answers and admin-only approvals separate', async t => {
  const { messenger, prompt, react } = fixture(t, VoiceChannel.prototype);
  const question = prompt();
  const requested = messenger.requestUserInput('どの地域ですか？');
  await question;
  assert.equal(consumeQuestionReply(post('福岡', '999')), false);
  assert.equal(consumeQuestionReply(post('東京')), true);
  assert.equal((await requested).answer, '東京');

  const approval = prompt();
  const approved = messenger.requestApproval('許可しますか？', 1000);
  await approval;
  assert.equal(consumeQuestionReply(post('許可')), false);
  react('101', '✅');
  react('999', '❌');
  assert.equal(await approved, false);
});

test('spoken input answers only the current question for that participant, never a permission prompt', async t => {
  const { client, prompt, react } = fixture(t, VoiceChannel.prototype);
  const fetch = t.mock.method(client.channels, 'fetch');
  const signal = new AbortController().signal;
  const speak = t.mock.fn();
  const clarification = t.mock.fn();
  await assert.rejects(askDiscordQuestion(client, {
    channelId: '100', requesterId: '101', kind: 'voice',
  }, { question: '地域は？' }), /No active voice call/);
  const target = { channelId: '100', requesterId: '101', voice: { signal, sourceId: '12', speak, clarification, failed() {} } };
  const reply = askDiscordQuestion(client, target, { question: '地域は？' });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(speak.mock.calls[0].arguments.slice(0, 2), ['地域は？', 'prompt']);
  assert.equal(consumeQuestionReply(post('東京')), false);
  const now = performance.now();
  assert.equal(consumeVoiceAnswer('100', '101', signal, 0, '古い発話'), false);
  assert.equal(consumeVoiceAnswer('200', '101', signal, now, '別のチャンネル'), false);
  assert.equal(consumeVoiceAnswer('100', '102', signal, now, '別人'), false);
  assert.equal(consumeVoiceAnswer('100', '101', new AbortController().signal, now, '別の通話'), false);
  assert.equal(consumeVoiceAnswer('100', '101', signal, now, '東京。'), true);
  assert.equal((await reply).answer, '東京');
  const waiting = prompt();
  const approval = askDiscordQuestion(client, target, { question: 'private operation' }, { mode: 'confirm' });
  await waiting;
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(speak.mock.calls[1].arguments, ['承認が必要です。通話のチャットを確認してください。', 'prompt']);
  assert.equal(consumeVoiceAnswer('100', '101', signal, performance.now(), '許可'), false);
  assert.doesNotMatch(JSON.stringify(speak.mock.calls.map(c => c.arguments)), /private operation/);
  react('999', '❌');
  assert.equal((await approval).answer, '❌');
  assert.deepEqual(clarification.mock.calls.map(c => c.arguments), [['地域は？', '東京']]);
});

test('resolving a chat approval withdraws its own pending voice notice', async t => {
  const { client, prompt, react } = fixture(t, VoiceChannel.prototype);
  const signal = new AbortController().signal;
  const playback = Promise.withResolvers<boolean>();
  const cancel = t.mock.fn(() => playback.resolve(false));
  const speak = t.mock.fn(() => ({ status: 'queued' as const, finished: playback.promise, cancel }));
  const waiting = prompt();
  const approval = askDiscordQuestion(client, {
    channelId: '100', requesterId: '101', voice: { signal, sourceId: '12', speak, failed() {} },
  }, { question: 'private operation' }, { mode: 'confirm' });
  await waiting;
  assert.equal(speak.mock.callCount(), 1);
  assert.equal(cancel.mock.callCount(), 0);
  react('999', '✅');
  assert.equal((await approval).answer, '✅');
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(signal.aborted, false);
});

test('only the spoken question carries Irodori tags, leaving choices and history in plain text', async t => {
  const { client } = fixture(t, VoiceChannel.prototype);
  const signal = new AbortController().signal;
  const speak = t.mock.fn(), clarification = t.mock.fn();
  const voice = { signal, sourceId: '12', irodori: true, speak, clarification, failed() {} };
  const question = '[curious] <soft>どの地域ですか？</soft>';
  const pending = askDiscordQuestion(client, { channelId: '100', requesterId: '101', voice }, {
    question, options: [{ label: '東京' }, { label: '大阪' }], allowFreeform: false,
  });
  assert.deepEqual(speak.mock.calls[0].arguments.slice(0, 2), [question + ' 東京 大阪', 'prompt']);
  assert.equal(consumeVoiceAnswer('100', '101', signal, performance.now(), '東京。'), true);
  assert.equal((await pending).answer, '東京');
  assert.deepEqual(clarification.mock.calls[0].arguments, ['どの地域ですか？', '東京']);
});

test('spoken choices wait for playback and cannot overlap or take an answer from chat', async t => {
  const { client, messenger, prompt } = fixture(t, VoiceChannel.prototype);
  const playback = Promise.withResolvers<boolean>();
  const speak = t.mock.fn(() => playback.promise);
  const signal = new AbortController().signal;
  const target = { channelId: '100', requesterId: '101', voice: { signal, sourceId: '12', speak, failed() {} } };
  const spoken = askDiscordQuestion(client, target, {
    question: '地域は？', options: [{ label: '大阪' }, { label: '東京' }], allowFreeform: false,
  });
  await assert.rejects(askDiscordQuestion(client, target, { question: 'いつ？' }), /Already waiting/);
  assert.deepEqual(speak.mock.calls.map(c => c.arguments.slice(0, 2)), [['地域は？ 大阪 東京', 'prompt']]);
  const early = performance.now();
  assert.equal(consumeVoiceAnswer('100', '101', signal, early, '東京'), false);
  playback.resolve(true);
  await setImmediate();
  assert.equal(consumeVoiceAnswer('100', '101', signal, early, '東京'), false);
  const ready = prompt();
  const typed = messenger.requestUserInput('チャットの質問');
  await ready;
  assert.equal(consumeQuestionReply(post('大阪')), true);
  assert.equal((await typed).answer, '大阪');
  assert.equal(consumeVoiceAnswer('100', '101', signal, performance.now(), '不明'), false);
  assert.equal(consumeVoiceAnswer('100', '101', signal, performance.now(), '２。'), true);
  assert.equal((await spoken).answer, '東京');
  assert.equal(consumeVoiceAnswer('100', '101', signal, performance.now(), '大阪'), false);
});

test('spoken questions release the participant and resume the provider on cancellation, playback failure and timeout', async t => {
  const { client } = fixture(t, VoiceChannel.prototype);
  const fetch = t.mock.method(client.channels, 'fetch');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const participant = new AbortController();
  const turn = new AbortController();
  const clarification = t.mock.fn(), resume = t.mock.fn();
  const playback = Promise.withResolvers<boolean>();
  const ask = (speak: () => Promise<boolean>, signal?: AbortSignal) => askDiscordQuestion(client, {
    channelId: '100', requesterId: '101', signal,
    voice: { signal: participant.signal, sourceId: '12', speak, clarification, failed() {} },
  }, { question: 'どこ？' }, { timeoutMs: 100, pause: () => resume });
  const abandoned = ask(() => playback.promise, turn.signal);
  turn.abort();
  assert.equal((await abandoned).cancelled, true);
  assert.equal((await ask(async () => false)).cancelled, true);
  assert.equal((await ask(async () => { throw new Error('unavailable'); })).cancelled, true);
  const timeout = ask(async () => true);
  playback.resolve(false);
  await setImmediate();
  t.mock.timers.tick(100);
  assert.equal((await timeout).timedOut, true);
  const leaving = ask(async () => true);
  participant.abort();
  assert.equal((await leaving).cancelled, true);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(clarification.mock.callCount(), 0);
  assert.equal(resume.mock.callCount(), 5);
});

test('plain answers are restricted to the requester and channel and consumed only once', async t => {
  const { messenger, prompt } = fixture(t);
  const ready = prompt();
  const request = messenger.requestUserInput('どの地域の天気を調べますか？');
  await ready;
  const answer = post('東京');
  for (const other of [
    post('大阪', '999'), post('!watch off'), post('  '),
    { ...answer, channelId: '200' }, { ...answer, webhookId: '123' },
    { ...answer, system: true }, { ...answer, author: { id: '101', bot: true } },
    { ...answer, attachments: new Map([['file', {}]]) },
    { ...answer, mentions: { users: new Map([['999', {}]]) } },
  ]) assert.equal(consumeQuestionReply(other as Message), false);
  await receive({
    duplicate: () => false,
    filter: { shouldRespond() { assert.fail('Answer reached normal chat'); } },
    growth: { forChannel() { assert.fail('Answer reached learning'); } },
  } as unknown as MessageContext, { ...answer, guildId: '123' } as Message);
  assert.deepEqual(await request, { answer: '東京', wasFreeform: true });
  assert.equal(consumeQuestionReply(post('次の依頼')), false);
});

test('concurrent questions for one requester require a direct reply until only one remains', async t => {
  const { messenger, prompt } = fixture(t);
  const first = prompt();
  const city = messenger.requestUserInput('地域は？');
  const id = await first;
  const second = prompt();
  const day = messenger.requestUserInput('いつ？');
  await second;
  assert.equal(consumeQuestionReply(post('明日')), false);
  assert.equal(consumeQuestionReply(reply(id, '東京')), true);
  assert.equal(consumeQuestionReply(post('明日')), true);
  assert.equal((await city).answer, '東京');
  assert.equal((await day).answer, '明日');
});

test('Copilot accepts only a human requester replying to the specific prompt', async t => {
  const { messenger, prompt } = fixture(t);
  const ready = prompt();
  const request = messenger.requestUserInput('質問');
  const id = await ready;
  assert.equal(consumeQuestionReply(reply('other', 'wrong prompt')), false);
  assert.equal(consumeQuestionReply({ ...reply(id, 'wrong channel'), channelId: '2' } as Message), false);
  assert.equal(consumeQuestionReply({ ...reply(id, 'forward'), type: MessageType.Default } as Message), false);
  assert.equal(consumeQuestionReply(reply(id, 'admin', '999')), true);
  assert.equal(consumeQuestionReply(reply(id, 'bot', '101', true)), true);
  assert.equal(consumeQuestionReply(reply(id, 'answer')), true);
  assert.deepEqual(await request, { answer: 'answer', wasFreeform: true });
  assert.equal(consumeQuestionReply(reply(id, 'late answer')), false);
  messenger.requesterId = undefined;
  await assert.rejects(messenger.requestUserInput('unsolicited'), /requester/);
});

test('consumed replies bypass watch, learning and ordinary chat even in all mode', async t => {
  const { messenger, prompt } = fixture(t);
  const ready = prompt();
  const request = messenger.requestUserInput('質問');
  const id = await ready;
  const context = {
    duplicate: () => false,
    filter: { shouldRespond() { assert.fail('Answer sent to response filter'); } },
    agent() { assert.fail('Answer added to the ordinary queue'); },
  } as unknown as MessageContext;
  await receive(context, reply(id, 'answer'));
  assert.equal((await request).answer, 'answer');
});

test('MCP requires a matching current request and enforces requester, choices and multi-selection', async t => {
  const { client, prompt, react } = fixture(t);
  const options = [{ label: 'red' }, { label: 'blue' }];
  const questions = [
    { question: 'first', options, allowFreeform: false },
    { question: 'second', options, multiSelect: true, allowFreeform: false },
  ];
  const args = { channelId: '100', questions };
  await assert.rejects(askUser(client, args, 'missing'), /requester/);
  t.after(bindMcpQueue('test', {
    channelId: args.channelId, requesterId: '101', model: 'test', queue: [], meter: { sent: 0, sentMessages() {} },
  }));
  await assert.rejects(askUser(client, { ...args, channelId: '123' }, 'test'), /requester/);
  const ready = prompt();
  const request = askUser(client, args, 'test');
  const first = await ready;
  const next = prompt();
  react('999', '1️⃣');
  react('101', '1️⃣', true);
  consumeQuestionReply(reply(first, 'free text'));
  react('101', '2️⃣');
  const second = await next;
  consumeQuestionReply(reply(second, 'blue,invalid'));
  assert.equal(consumeQuestionReply(post('１,blue,red')), true);
  const { responses } = JSON.parse((await request).content[0].text);
  assert.equal(responses[0].answer, 'blue');
  assert.deepEqual(responses[1].answers, ['red', 'blue']);
});

test('ACP approval requires an authorized reaction, independently of the person asking', async t => {
  const { messenger, prompt, react } = fixture(t);
  const ready = prompt();
  const request = messenger.requestUserInput('承認', ['Allow', 'Deny'], false, 'approval');
  const id = await ready;
  react('101', '1️⃣');
  react('999', '1️⃣', true);
  assert.equal(consumeQuestionReply(post('Allow')), false);
  assert.equal(consumeQuestionReply(post('Allow', '999')), false);
  consumeQuestionReply(reply(id, 'Allow', '999'));
  react('999', '2️⃣');
  assert.deepEqual(await request, { answer: 'Deny', wasFreeform: false });
});

test('only authorized humans can page through approval buttons and select beyond ten', async t => {
  const { messenger, prompt, posts, edits, click } = fixture(t);
  const ready = prompt();
  const options = Array.from({ length: 21 }, (_, i) => '操作' + (i + 1));
  const request = messenger.requestUserInput('承認', options, false, 'approval');
  const id = await ready;
  assert.match(posts[0].content, /21\. 操作21/);
  assert.equal(consumeQuestionReply(reply(id, '11', '999')), true);
  await click('次へ', '101');
  await click('1', '999', true);
  await click('次へ');
  await click('次へ');
  await click('21', '101');
  await click('前へ');
  await click('11');
  assert.deepEqual(await request, { answer: '操作11', wasFreeform: false });
  assert.deepEqual(edits[0].components, []);
  assert.match(edits[0].content, /回答済み/);
  assert.equal(consumeQuestionReply(reply(id, '11')), false);
});

test('a pending page change cannot extend approval or restore controls after timeout', async t => {
  const { client, prompt, posts, edits, click, pageUpdate } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const updating = Promise.withResolvers<void>();
  pageUpdate.mock.mockImplementation(() => updating.promise);
  const options = Array.from({ length: 11 }, (_, i) => ({ label: '選択' + (i + 1) }));
  const ready = prompt();
  const request = askDiscordQuestion(client, { channelId: '100' }, { question: 'あ'.repeat(2100), options },
    { mode: 'approval', timeoutMs: 50 });
  await ready;
  assert.match(posts[0].files![0].attachment.toString(), /11\. 選択11/);
  t.mock.timers.tick(40);
  await click('次へ');
  t.mock.timers.tick(10);
  assert.ok((await request).timedOut);
  updating.resolve();
  await setImmediate();
  await click('11');
  assert.equal(edits.length, 1);
  assert.match(edits[0].content, /タイムアウト/);
  assert.deepEqual(edits[0].components, []);
});

test('a near-limit prompt replaces its instructions with the final status without cutting text', async t => {
  const { messenger, prompt, posts, edits } = fixture(t);
  const question = 'あ'.repeat(1965);
  const ready = prompt();
  const requested = messenger.requestUserInput(question);
  const id = await ready;
  assert.equal(consumeQuestionReply(reply(id, '東京')), true);
  assert.equal((await requested).answer, '東京');
  assert.match(posts[0].content, /回答を送れます/);
  assert.match(edits[0].content, /回答済み/);
  for (const part of [...posts, ...edits]) {
    assert.ok(part.content.length <= 2000 && part.content.includes(question));
    assert.equal(part.files, undefined);
    assert.deepEqual(part.allowedMentions, { parse: [] });
  }
});

test('long questions keep the complete choices and a single requester-only reaction target', async t => {
  const { client, prompt, posts, edits, react } = fixture(t);
  const ready = prompt();
  const description = '詳細🌸'.repeat(900);
  const requested = askDiscordQuestion(client, { channelId: '100', requesterId: '101' }, {
    question: 'どちらですか？', options: [{ label: '東京', description }, { label: '大阪' }],
  });
  const id = await ready;
  assert.equal(posts.length, 1);
  assert.match(posts[0].content, /添付.*\n.*リアクション/);
  const [file] = posts[0].files!;
  assert.equal(file.name, 'question.txt');
  assert.ok(file.attachment.toString().includes('どちらですか？\n1️⃣ 東京 - ' + description + '\n2️⃣ 大阪'));
  react('999', '1️⃣');
  react('101', '2️⃣');
  assert.equal((await requested).answer, '大阪');
  assert.equal(consumeQuestionReply(reply(id, 'late')), false);
  assert.match(edits[0].content, /回答済み/);
  assert.ok(edits[0].content.length <= 2000);
});

test('long confirmations reserve space for approval, rejection, cancellation and timeout', async t => {
  const { client, prompt, posts, edits, react } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const question = '🌸'.repeat(1000);
  for (const [action, status] of [['✅', '許可されました'], ['❌', '拒否されました'], ['stop', '取り消しました'], ['wait', 'タイムアウト']]) {
    const controller = new AbortController();
    const ready = prompt();
    const answer = askDiscordQuestion(client, { channelId: '100', signal: controller.signal }, { question },
      { mode: 'confirm', timeoutMs: 50 });
    await ready;
    const sent = posts.at(-1)!;
    assert.ok(sent.content.length <= 2000);
    assert.equal(sent.files![0].attachment.toString(), question);
    react('101', '✅');
    if (action === 'stop') controller.abort();
    else if (action === 'wait') t.mock.timers.tick(50);
    else react('999', action);
    assert.equal((await answer).answer, action === 'stop' || action === 'wait' ? '' : action);
    const edited = edits.at(-1)!;
    assert.ok(edited.content.length <= 2000 && edited.content.includes(status));
    assert.equal(edited.files, undefined);
  }
});

test('deleting any kind of Discord question releases the wait without consuming the next request', async t => {
  const { client, edits, prompt, remove } = fixture(t);
  const resume = t.mock.fn(() => {});
  for (const count of [0, 2, 11]) {
    const ready = prompt();
    const request = askDiscordQuestion(client, { channelId: '100', requesterId: '101' }, {
      question: '質問', options: Array.from({ length: count }, (_, i) => ({ label: String(i) })),
    }, { mode: count > 10 ? 'approval' : undefined, pause: () => resume });
    const id = await ready;
    remove(id);
    assert.equal(consumeQuestionReply(reply(id, 'late')), false);
    assert.equal(consumeQuestionReply(post('次の依頼')), false);
    assert.equal((await request).cancelled, true);
  }
  assert.equal(resume.mock.callCount(), 3);
  assert.deepEqual(edits, []);
});

test('form booleans distinguish rejection, approval, deletion and timeout', async t => {
  const { messenger, prompt, react, remove } = fixture(t);
  const ask = (timeout: number) => elicit(messenger, '設定', {
    properties: { enabled: { type: 'boolean', default: true } }, required: ['enabled'],
  }, timeout);
  assert.deepEqual(await ask(10), { action: 'cancel' });
  const pending = prompt();
  const optional = elicit(messenger, '設定', {
    properties: { enabled: { type: 'boolean', default: true } },
  }, 1000);
  remove(await pending);
  assert.deepEqual(await optional, { action: 'cancel' });
  for (const emoji of ['❌', '✅']) {
    const ready = prompt();
    const result = ask(1000);
    await ready;
    react('999', emoji);
    assert.deepEqual(await result, { action: 'accept', content: { enabled: emoji === '✅' } });
  }
});

test('Claude and Copilot forms validate responses and map visible options to their declared values', async t => {
  const { messenger } = fixture(t);
  let answer = '';
  t.mock.method(messenger, 'requestUserInput', async (_prompt: string, choices?: string[], free?: boolean) => {
    if (choices) assert.equal(free, false);
    return { answer, wasFreeform: !choices };
  });
  const ask = (field: ElicitationSchemaProperty, text: string, required = true) => {
    answer = text;
    return elicit(messenger, '入力', { properties: { x: field }, required: required ? ['x'] : [] }, 1000);
  };
  for (const text of ['未定', '2.5', '1e400', '0x10', '9007199254740992', '  ']) {
    assert.deepEqual(await ask({ type: 'integer' }, text), { action: 'cancel' });
  }
  assert.deepEqual(await ask({ type: 'number', minimum: 1 }, '0.5'), { action: 'cancel' });
  assert.deepEqual(await ask({ type: 'number' }, '-3.5'), { action: 'accept', content: { x: -3.5 } });
  assert.deepEqual(await ask({ type: 'integer' }, '0'), { action: 'accept', content: { x: 0 } });
  const choice = { type: 'string', enum: ['春', '夏'] };
  assert.deepEqual(await ask(choice, '秋'), { action: 'cancel' });
  assert.deepEqual(await ask(choice, '夏'), { action: 'accept', content: { x: '夏' } });
  const titled = { oneOf: [{ title: '春', const: 'spring' }, { title: '夏', const: 'summer' }] };
  assert.deepEqual(await ask(titled, '秋'), { action: 'cancel' });
  assert.deepEqual(await ask(titled, '夏'), { action: 'accept', content: { x: 'summer' } });
  assert.deepEqual(await ask({ ...choice, default: '秋' }, '', false), { action: 'cancel' });
  assert.deepEqual(await ask({ ...choice, default: '春' }, '', false), { action: 'accept', content: { x: '春' } });
  assert.deepEqual(await ask({ type: 'integer' }, '', false), { action: 'accept', content: {} });
});

test('questions are removed on timeout', async t => {
  const { messenger, prompt } = fixture(t);
  process.env.USER_RESPONSE_TIMEOUT_MS = '10';
  const ready = prompt();
  const request = messenger.requestUserInput('質問');
  const id = await ready;
  assert.deepEqual(await request, { answer: '', wasFreeform: true });
  assert.equal(consumeQuestionReply(reply(id, 'late')), false);
  assert.equal(consumeQuestionReply(post('late')), false);
});

function copilotTurn(t: TestContext, timeout?: number) {
  const chat = fixture(t);
  if (timeout === undefined) delete process.env.COPILOT_TURN_TIMEOUT_MS;
  else process.env.COPILOT_TURN_TIMEOUT_MS = String(timeout);
  process.env.USER_RESPONSE_TIMEOUT_MS = '300000';
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1 });
  const controller = new AbortController();
  const { messenger } = chat;
  messenger.activeRequest = {
    requesterId: messenger.requesterId, channelId: messenger.channelId, signal: controller.signal,
    meter: { sent: 0, sentMessages() {} }, queue: [], model: 'test',
  };
  const provider = new CopilotCodeProvider({ messenger } as unknown as CopilotProviderContext);
  const events = new EventEmitter();
  const abort = t.mock.fn(async () => {});
  const session = {
    async send() { return 'sent'; },
    on(callback: () => void) {
      events.on('sdk', callback);
      return () => events.off('sdk', callback);
    },
    abort,
  } as unknown as CopilotSession;
  const turn = provider['sendAndWaitForDiscordReply'](session, { prompt: 'test' });
  return { ...chat, events, abort, controller, turn };
}

test('Copilot suspends only the time spent waiting for input, including overlapping manual approvals', async t => {
  const { messenger, prompt, react, abort, turn } = copilotTurn(t);
  const rejected = assert.rejects(turn, /Timeout/);
  t.mock.timers.tick(20_000);
  const question = prompt();
  const input = messenger.requestUserInput('選んでください');
  const id = await question;
  t.mock.timers.tick(90_000);
  const permission = prompt();
  const approval = messenger.requestApproval('許可しますか', 300_000);
  await permission;
  assert.ok(consumeQuestionReply(reply(id, '回答')));
  assert.equal((await input).answer, '回答');
  t.mock.timers.tick(90_000);
  react('101', '❌');
  react('999', '✅');
  assert.equal(await approval, true);
  assert.equal(messenger.activeRequest?.questionAsked, true);
  t.mock.timers.tick(579_999);
  assert.equal(abort.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(abort.mock.callCount(), 1);
  assert.equal(messenger.pauseForInput, undefined);
});

test('Copilot uses the configured turn deadline and keeps the timer across tool calls', async t => {
  const { abort, events, turn } = copilotTurn(t, 900_000);
  const rejected = assert.rejects(turn, /Timeout/);
  t.mock.timers.tick(600_000);
  events.emit('sdk', { type: 'tool.execution_start', data: { toolName: 'run_func' } });
  t.mock.timers.tick(299_999);
  assert.equal(abort.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(abort.mock.callCount(), 1);
});

test('cancelling a Copilot turn also closes pending questions and denies manual approvals', async t => {
  const { messenger, prompt, react, abort, controller, turn } = copilotTurn(t);
  const question = prompt();
  const input = messenger.requestUserInput('質問');
  const id = await question;
  const permission = prompt();
  const approval = messenger.requestApproval('許可しますか', 300_000);
  await permission;
  const rejected = assert.rejects(turn, /cancelled/);
  controller.abort();
  await rejected;
  react('999', '✅');
  assert.equal(await approval, false);
  assert.equal((await input).answer, '');
  assert.equal(consumeQuestionReply(reply(id, 'late')), false);
  t.mock.timers.tick(400_000);
  assert.equal(abort.mock.callCount(), 1);
  assert.equal(messenger.pauseForInput, undefined);
});

test('failed Copilot sends do not complete the turn or masquerade as delivery', async t => {
  const { messenger, events, turn } = copilotTurn(t);
  const failure = messenger.onToolFailure = t.mock.fn(() => {});
  events.emit('sdk', { type: 'tool.execution_start', data: { toolName: 'send_message', toolCallId: '1' } });
  events.emit('sdk', { type: 'tool.execution_complete', data: { toolCallId: '1', success: false } });
  await setImmediate();
  assert.equal(failure.mock.callCount(), 1);
  assert.equal(messenger.activeRequest?.toolStarted, true);
  assert.equal(events.listenerCount('sdk'), 1);
  assert.equal(messenger.activeRequest?.meter.sent, 0);
  const rejected = assert.rejects(turn, /Cannot read/);
  events.emit('sdk', { type: 'session.error', data: { message: 'Cannot read properties of null' } });
  await rejected;
  assert.equal(events.listenerCount('sdk'), 0);
});

test('an unanswered MCP question is closed on session abort before asking another', async t => {
  const { client, prompt } = fixture(t);
  const controller = new AbortController();
  t.after(bindMcpQueue('ask', {
    channelId: '100', requesterId: '101', model: 'test', queue: [], signal: controller.signal,
    meter: { sent: 0, sentMessages() {} },
  }));
  const ready = prompt();
  const result = askUser(client, {
    channelId: '100', questions: [{ question: 'first' }, { question: 'next' }],
  }, 'ask');
  const id = await ready;
  controller.abort();
  await assert.rejects(result, /request ended/);
  assert.equal(consumeQuestionReply(reply(id, 'late')), false);
});
