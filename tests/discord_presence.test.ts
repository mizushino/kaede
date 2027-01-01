import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Client, PresenceData } from 'discord.js';
import { DiscordMessenger } from '../src/discord/messenger.js';

function bot() {
  const updates: string[] = [];
  const client = { user: {
    setPresence({ status, activities }: PresenceData) {
      updates.push(status === 'idle' ? 'idle' : activities?.[0]?.name ?? 'online');
    },
  } } as unknown as Client;
  // The same channel can have separate agents for chat and scheduled work.
  return { first: new DiscordMessenger(client, '1'), second: new DiscordMessenger(client, '1'), updates };
}

test('finishing an older session leaves the active Discord presence alone', () => {
  const { first, second, updates } = bot();
  first.setStatus('one');
  second.setStatus('two');
  first.clearStatus();
  first.setIdle();
  first.dispose();
  assert.deepEqual(updates, ['one', 'two']);
  second.setIdle();
  assert.deepEqual(updates, ['one', 'two', 'idle']);
});

test('clearing the latest activity reveals a peer and keeps a busy bot online', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const { first, second, updates } = bot();
  first.setStatus('one');
  second.setStatus('two');
  second.clearStatus();
  t.mock.timers.tick(1000);
  assert.equal(updates.at(-1), 'one');
  first.setIdle();
  assert.equal(updates.at(-1), 'online');
  second.setIdle();
  assert.equal(updates.at(-1), 'idle');
});

test('disposal releases only its own activity and late updates cannot revive it', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const { first, second, updates } = bot();
  const other = bot();
  first.setStatus('one');
  second.setStatus('two');
  other.first.setStatus('other');
  second.setStatus('pending');
  second.dispose();
  second.setStatus('late');
  t.mock.timers.tick(2000);
  assert.deepEqual(updates, ['one', 'two', 'one']);
  first.dispose();
  assert.equal(updates.at(-1), 'idle');
  assert.deepEqual(other.updates, ['other']);
  other.first.dispose();
});

test('an immediate next turn owns its status even when both sessions show the same activity', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const { first, second, updates } = bot();
  first.setStatus('reading');
  second.setStatus('reading');
  first.setIdle();
  first.setStatus('writing');
  second.setIdle();
  assert.equal(updates.at(-1), 'writing');
  first.setIdle();
  assert.deepEqual(updates, ['reading', 'writing', 'idle']);
});
