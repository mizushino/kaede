import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { TextChannel, type Client } from 'discord.js';
import { bindMcpQueue, hasDiscordOutcome, type ActiveRequest } from '../src/core/queue_state.js';
import type { QueuedMessage } from '../src/core/messages.js';
import { DiscordTools } from '../src/mcp/discord_tools.js';
import { listenForCodexInput } from '../src/providers/codex_steering.js';

for (const receipt of ['accepted', 'late', 'disconnected']) {
  test('MCP send_message overlapping a Codex text steer: ' + receipt, async t => {
    const content = '明日の天気です';
    const correction: QueuedMessage = {
      message: { id: '2', channelId: '1', requesterId: '4', author: 'user', content: 'やっぱり今日' },
      model: 'm', files: [], attachments: [],
    };
    const request: ActiveRequest = {
      queue: [correction], requesterId: '4', channelId: '1', model: 'm',
      meter: { sent: 0, sentMessages() {} },
    };
    t.after(bindMcpQueue(receipt, request));
    const posted: string[] = [];
    const channel = Object.create(TextChannel.prototype);
    channel.send = async (reply: { content: string }) => {
      posted.push(reply.content);
      return { id: '3', author: { id: '5', username: 'bot' } };
    };
    const tools = new DiscordTools({ channels: { fetch: async () => channel } } as unknown as Client);
    const steer = Promise.withResolvers<boolean>();
    t.after(listenForCodexInput(request, () => correction.message.content, () => steer.promise));
    for (let i = 0; i < 2; i++) {
      const draft = await tools.sendMessage({ channelId: '1', messageId: '1', content }, receipt);
      assert.equal(JSON.parse(draft.content[0].text).reason, 'incoming_correction');
      assert.deepEqual(posted, []);
    }
    assert.equal(hasDiscordOutcome(request), false);
    if (receipt === 'disconnected') steer.reject(new Error('connection lost'));
    else steer.resolve(receipt === 'accepted');
    await setImmediate();
    assert.equal(request.pendingSteerDrafts, undefined);
    if (receipt === 'late') {
      assert.equal(request.deferred, true);
      assert.equal(request.queue.length, 2);
      assert.equal(request.queue[0].message.kind, 'draft');
      assert.ok(request.queue[0].message.content.includes(content));
      assert.equal(request.queue[1], correction);
    } else {
      assert.deepEqual(request.queue, []);
      assert.equal(request.inputSteered, true);
      assert.equal(hasDiscordOutcome(request), false);
    }
    if (receipt === 'accepted') {
      await tools.sendMessage({ channelId: '1', messageId: '2', content: '今日の天気です' }, receipt);
      assert.deepEqual(posted, ['今日の天気です']);
    }
  });
}

for (const timing of ['dispose-before-ready', 'dispose-after-ready', 'handoff-before-ready', 'handoff-after-ready']) {
  test('speculative Codex attachment preparation releases files exactly once: ' + timing, async t => {
    const lifetime = new AbortController();
    const originalTurn = new AbortController();
    const ready = Promise.withResolvers<() => Promise<void>>();
    const removeFiles = t.mock.fn(async () => {});
    const download = t.mock.fn(() => ready.promise);
    const file: QueuedMessage = {
      message: { id: '2', channelId: '1', requesterId: '4', author: 'user', content: 'file' },
      model: 'm', files: [], attachments: [], prepare: download,
    };
    const request: ActiveRequest = {
      queue: [file], requesterId: '4', channelId: '1', model: 'm',
      meter: { sent: 0, sentMessages() {} }, queueLifetime: lifetime.signal, signal: originalTurn.signal,
    };
    const steer = t.mock.fn(async () => true);
    const stop = listenForCodexInput(request, () => 'unexpected input', steer);
    await setImmediate();
    if (timing.endsWith('after-ready')) {
      ready.resolve(removeFiles);
      await setImmediate();
    }
    stop();
    originalTurn.abort();
    // Ending a turn must preserve files queued for a successor.
    assert.equal(removeFiles.mock.callCount(), 0);
    const item = request.queue.shift()!;
    const acquired = timing.startsWith('handoff') ? item.prepare!() : undefined;
    lifetime.abort();
    ready.resolve(removeFiles);
    await setImmediate();
    if (acquired) {
      const cleanup = await acquired;
      assert.equal(removeFiles.mock.callCount(), 0);
      assert.ok(cleanup);
      await cleanup();
    }
    assert.equal(removeFiles.mock.callCount(), 1);
    assert.equal(download.mock.callCount(), 1);
    assert.equal(steer.mock.callCount(), 0);
  });
}
