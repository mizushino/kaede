import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Client, DMChannel, MessageType, StageChannel, VoiceChannel } from 'discord.js';
import { DiscordMessenger } from '../src/discord/messenger.js';

test('voice channel chat supports acknowledged replies, history, typing and errors', async t => {
  const author = { id: '10', username: 'bot', bot: true };
  const sent = { id: '123', author, type: MessageType.Reply, content: '回答', createdAt: new Date(), reference: { messageId: '100' } };
  const send = t.mock.fn(async (_payload: unknown) => sent);
  const sendTyping = t.mock.fn(async () => {});
  const channel = Object.assign(Object.create(VoiceChannel.prototype), {
    send, sendTyping, messages: { fetch: async () => new Map([[sent.id, sent]]) },
  });
  const client = { user: author, channels: { fetch: async () => channel } } as unknown as Client;
  const messenger = new DiscordMessenger(client, '1');
  t.after(() => messenger.dispose());
  await messenger.startTyping();
  const receipt = await messenger.sendMessage('1', '回答', '100');
  assert.equal(sendTyping.mock.callCount(), 1);
  assert.deepEqual(receipt.messageIds, ['123']);
  assert.deepEqual(send.mock.calls[0].arguments, [{ content: '回答', reply: { messageReference: '100', failIfNotExists: false } }]);
  const [reply] = await messenger.getMessages('1', 5);
  assert.equal(reply.isSelf, true);
  assert.equal(reply.replyToMessageId, '100');
  assert.equal(reply.content, '回答');
  await messenger.sendError('失敗');
  assert.equal(send.mock.calls[1].arguments[0], '⚠️ Error: 失敗');
});

test('stage and DM channels remain excluded from guild chat tools', async t => {
  for (const proto of [StageChannel.prototype, DMChannel.prototype]) {
    const send = t.mock.fn();
    const channel = Object.assign(Object.create(proto), { send });
    const messenger = new DiscordMessenger({ channels: { fetch: async () => channel } } as unknown as Client, '1');
    messenger.requesterId = '101';
    await assert.rejects(messenger.sendMessage('1', '回答'), /Channel not found/);
    await assert.rejects(messenger.getMessages('1', 5), /Channel not found/);
    await assert.rejects(messenger.requestUserInput('質問'), /Channel not found/);
    await messenger.sendError('失敗');
    assert.equal(send.mock.callCount(), 0);
  }
});
