import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { getTasks } from 'node-cron';
import { Scheduler, type ScheduleEntry } from '../src/core/scheduler.js';
import { logger } from '../src/core/logger.js';

const sample = { channelId: '123', prompt: 'private text', cron: '0 9 * * *' };

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'kaede-schedule-'));
  const file = path.join(root, 'state', 'schedules.json');
  const workspace = path.join(root, 'workspace');
  const template = path.join(workspace, 'prompts', 'schedules', 'daily.md');
  fs.mkdirSync(path.dirname(template), { recursive: true });
  fs.writeFileSync(template, 'First version');
  const standalone = Scheduler.forManagement(file, workspace);
  const calls: ScheduleEntry[] = [];
  const runtime = new Scheduler(file, async entry => { calls.push(entry); }, 'Asia/Tokyo', workspace);
  t.after(() => {
    runtime.dispose();
    standalone.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { file, workspace, template, standalone, runtime, calls };
}

test('standalone MCP and running bot share the latest schedule snapshot without duplicating timers', t => {
  const { standalone, runtime, file } = fixture(t);
  const first = standalone.add(sample);
  standalone.restore();
  assert.equal(getTasks().size, 0);
  runtime.restore();
  assert.equal(getTasks().size, 1);
  const second = standalone.add(sample);
  assert.equal(getTasks().size, 1);
  const third = runtime.add(sample);
  assert.equal(getTasks().size, 3);
  assert.deepEqual(standalone.list(), [first, second, third]);
  assert.equal(new Set(runtime.list().map(item => item.id)).size, 3);
  assert.throws(() => runtime.add(first), /already exists/);
  assert.ok(standalone.remove(first.id));
  assert.ok(runtime.remove(second.id));
  assert.ok(!standalone.remove(second.id));
  assert.deepEqual(runtime.list(), [third]);
  assert.equal(getTasks().size, 1);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  runtime.dispose();
  assert.equal(getTasks().size, 0);
});

test('templates are reloaded at firing, while the destination and raw prompts stay private', async t => {
  const { runtime, file, workspace, template, calls, standalone } = fixture(t);
  const entry = runtime.add({ ...sample, prompt: '@template:daily' });
  const [task] = getTasks().values();
  assert.deepEqual(standalone.list(), [entry]);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('First version'));
  await task.execute();
  fs.writeFileSync(template, 'Updated externally\n');
  await task.execute();
  assert.deepEqual(calls.map(c => c.prompt), ['First version', 'Updated externally']);
  fs.unlinkSync(template);
  t.mock.method(logger, 'error', () => {});
  await task.execute();
  assert.equal(calls.length, 2);
  fs.writeFileSync(file, JSON.stringify([{ ...entry, ...sample, channelId: '456' }]));
  await task.execute();
  assert.equal(calls[2].prompt, sample.prompt);
  assert.equal(calls[2].channelId, '456');
  assert.deepEqual(fs.readdirSync(workspace, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.json')), []);
  assert.ok(standalone.remove(entry.id));
  await task.execute();
  assert.equal(calls.length, 3);
});

test('cron and template checks are identical across callers, including unsafe files', t => {
  const { runtime, standalone, template, file } = fixture(t);
  fs.symlinkSync(template, path.join(path.dirname(template), 'linked.md'));
  fs.linkSync(template, path.join(path.dirname(template), 'hard.md'));
  for (const scheduler of [runtime, standalone]) {
    assert.throws(() => scheduler.add({ ...sample, cron: 'invalid' }), /Invalid cron/);
    for (const prompt of ['@template:../secret', '@template:missing', '@template:linked', '@template:hard', '@template:']) {
      assert.throws(() => scheduler.add({ ...sample, prompt }), /template/);
    }
  }
  assert.equal(fs.existsSync(file), false);
  assert.equal(getTasks().size, 0);
});

test('corruption and contending writers never cause schedule loss or an unpersisted timer', t => {
  const { runtime, standalone, file } = fixture(t);
  const entry = standalone.add(sample);
  const original = fs.readFileSync(file, 'utf8');
  fs.mkdirSync(file + '.lock');
  assert.throws(() => runtime.add(sample), /busy/);
  assert.throws(() => standalone.remove(entry.id), /busy/);
  assert.equal(getTasks().size, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  fs.rmdirSync(file + '.lock');
  for (const damaged of ['private text', '{}', JSON.stringify([{...entry, cron: 'bad'}]), JSON.stringify([entry, entry])]) {
    fs.writeFileSync(file, damaged);
    assert.throws(() => runtime.add(sample), /Cannot read schedules/);
    assert.throws(() => standalone.remove(entry.id), /Cannot read schedules/);
    assert.throws(() => runtime.list(), /Cannot read schedules/);
    assert.equal(fs.readFileSync(file, 'utf8'), damaged);
    assert.equal(getTasks().size, 0);
    assert.ok(!fs.existsSync(file + '.lock'));
  }
});

test('scheduler logs do not include prompts or callback error details', async t => {
  const { file, workspace } = fixture(t);
  const logs: unknown[][] = [];
  for (const level of ['log', 'error', 'warn'] as const) t.mock.method(logger, level, (...args: unknown[]) => logs.push(args));
  const scheduler = new Scheduler(file, async () => { throw new Error('private text'); }, 'Asia/Tokyo', workspace);
  t.after(() => scheduler.dispose());
  scheduler.add(sample);
  await [...getTasks().values()][0].execute();
  assert.ok(logs.length);
  assert.ok(!logs.flat().map(String).join('\n').includes('private text'));
});
