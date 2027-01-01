import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ChatInputCommandInteraction } from 'discord.js';
import { RequestCounter } from '../src/core/counter.js';
import { run as stats } from '../src/discord/commands/stats.js';
import type { Commands } from '../src/discord/commands/types.js';

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-counter-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'requests.json') };
}

async function report(counter: RequestCounter) {
  let message = '';
  await stats({ counter, current: () => undefined, responseFilter: { getEffectiveMode: () => 'all' } } as unknown as Commands, {
    options: { getInteger: () => 7 }, async deferReply() {},
    async editReply({ content }: { content: string }) { message = content; },
  } as unknown as ChatInputCommandInteraction);
  return message;
}

test('damaged request logs survive scheduled writes and shutdown while stats continue in memory', async t => {
  const { dir, file } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const data of ['{"logs":[', 'null', '[]', '{}', '{"logs":[null]}', '{"logs":[{"recv":"bad"}]}']) {
    fs.writeFileSync(file, data);
    const counter = new RequestCounter(dir);
    counter.flush();
    assert.equal(fs.readFileSync(file, 'utf8'), data);
    counter.startRequest('model', 1).sentMessages();
    t.mock.timers.tick(1500);
    assert.equal(fs.readFileSync(file, 'utf8'), data);
    const content = await report(counter);
    assert.match(content, /保存.*停止/);
    assert.match(content, /1 req .*↓1 ↑1/);
    counter.flush();
    assert.equal(fs.readFileSync(file, 'utf8'), data);
  }
});

test('request counters create missing state, preserve the last good version on failure and retry', async t => {
  const { dir, file } = fixture(t);
  const counter = new RequestCounter(dir);
  counter.startRequest('first', 1);
  counter.flush();
  assert.equal(new RequestCounter(dir).getLogs().length, 1);
  const before = fs.readFileSync(file, 'utf8');
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('write failure'); });
  counter.startRequest('second', 2).sentMessages(3);
  counter.flush();
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir), ['requests.json']);
  assert.match(await report(counter), /保存.*失敗/);
  rename.mock.restore();
  counter.flush();
  assert.doesNotMatch(await report(counter), /保存.*失敗/);
  assert.deepEqual(new RequestCounter(dir).getLogs().map(log => log.sent), [0, 3]);
});
