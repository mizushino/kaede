import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { type Client, type Message, MessageType, TextChannel } from 'discord.js';
import { bindMcpQueue } from '../src/core/queue_state.js';
import { type MessageContext, receive } from '../src/discord/messages.js';
import { DiscordMessenger } from '../src/discord/messenger.js';
import { consumeQuestionReply } from '../src/discord/questions.js';
import { askUser } from '../src/mcp/questions.js';

function fixture(t: TestContext) {
  const original = process.env;
  process.env = { ...original, USER_RESPONSE_TIMEOUT_MS: '1000', BOT_ADMIN_IDS: '999' };
  t.after(() => { process.env = original; });
  const sent = new EventEmitter();
  const channel = Object.create(TextChannel.prototype);
  let id = 0;
  channel.send = async () => {
    const message = {
      id: String(++id), reactions: { async removeAll() {} }, async edit() {}, async react() {},
      createReactionCollector({ filter }: {filter: (...args: unknown[]) => boolean}) {
        return { stop() {}, on(_event: string, collect: (reaction: unknown) => void) {
          react = (userId, name, bot = false) => {
            const reaction = { emoji: { name } };
            if (filter(reaction, { id: userId, bot })) collect(reaction);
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
    client, messenger, react: (user: string, name: string, bot?: boolean) => react(user, name, bot),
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
  consumeQuestionReply(reply(second, '１,blue,red'));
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
  consumeQuestionReply(reply(id, 'Allow', '999'));
  react('999', '2️⃣');
  assert.deepEqual(await request, { answer: 'Deny', wasFreeform: false });
});

test('questions are removed on timeout', async t => {
  const { messenger, prompt } = fixture(t);
  process.env.USER_RESPONSE_TIMEOUT_MS = '10';
  const ready = prompt();
  const request = messenger.requestUserInput('質問');
  const id = await ready;
  assert.deepEqual(await request, { answer: '', wasFreeform: true });
  assert.equal(consumeQuestionReply(reply(id, 'late')), false);
});
