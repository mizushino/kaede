import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { supervise, SWITCH_EXIT } from '../src/cli/supervisor.js';

const moduleURL = new URL('../src/cli/supervisor.ts', import.meta.url).href;
const configURL = new URL('../src/core/config.ts', import.meta.url).href;
const isolationURL = new URL('../src/core/isolation.ts', import.meta.url).href;

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-supervisor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [id, admin] of [['first', '123'], ['second', '456']]) {
    const state = path.join(root, '.kaede', id);
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'policy.json'), JSON.stringify({BOT_ADMIN_IDS: admin}));
    fs.writeFileSync(path.join(state, '.env'), id === 'first'
      ? 'DISCORD_BOT_TOKEN=first-only\nCODEX_API_KEY=first-provider\nGROWTH_API_KEY=first-growth' : '');
  }
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  const entry = path.join(root, 'worker.ts');
  const env = {
    PATH: process.env.PATH, HOME: root, pm_id: '0', AGENT: 'first',
    DISCORD_BOT_TOKEN: 'first-only', CODEX_API_KEY: 'first-provider', GROWTH_API_KEY: 'first-growth',
  };
  return { root, entry, env };
}

test('a one-shot switch survives Linux execve and reloads the selected bot without credentials from the old process', {
  skip: process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch),
}, async t => {
  const { root, entry, env } = fixture(t);
  const probe = path.join(root, 'one/probe.ts');
  fs.mkdirSync(path.dirname(probe));
  fs.writeFileSync(path.join(root, 'one/package.json'), '{"type":"module"}');
  fs.writeFileSync(probe, `
    import assert from 'node:assert/strict';
    import { requestSwitch, SWITCH_EXIT } from '${moduleURL}';
    assert.equal(process.env.KAEDE_RESTRICTED, '1');
    assert.equal(process.env.pm_id, '0');
    assert.throws(() => requestSwitch('second', '456'));
    assert.throws(() => requestSwitch('missing', '123'));
    requestSwitch('second', '123');
    assert.throws(() => requestSwitch('second', '123'));
    process.exit(SWITCH_EXIT);
  `);
  fs.writeFileSync(entry, `
    import assert from 'node:assert/strict';
    import { loadBotEnvironment } from '${configURL}';
    import { launchRestricted } from '${isolationURL}';
    assert.equal(process.argv[2], '--kaede-worker');
    loadBotEnvironment();
    if (process.env.AGENT === 'first') {
      assert.equal(process.env.DISCORD_BOT_TOKEN, 'first-only');
      process.env.WORKSPACE_DIR = '${root}/one';
      process.env.CONFIG_DIR = '${root}/state';
      process.env.TEMPORARY_DIR = '${root}/temp';
      process.chdir(${JSON.stringify(process.cwd())});
      launchRestricted('${probe}');
    }
    assert.equal(process.env.AGENT, 'second');
    assert.equal(process.env.BOT_ADMIN_IDS, '456');
    assert.equal(process.env.DISCORD_BOT_TOKEN, undefined);
    assert.equal(process.env.CODEX_API_KEY, undefined);
    assert.equal(process.env.GROWTH_API_KEY, undefined);
    process.exit(21);
  `);
  assert.equal(await supervise(entry, env, root), 21);
});

test('an ordinary exit, an invalid request or a forged administrator never starts another bot', async t => {
  const { root, entry, env } = fixture(t);
  const logs: string[] = [];
  t.mock.method(console, 'error', (s: string) => logs.push(s));
  for (const [status, target, userId] of [[0, '', '123'], [SWITCH_EXIT, 'missing', '123'], [SWITCH_EXIT, 'second', '456']] as const) {
    fs.writeFileSync(entry, `
      import fs from 'node:fs';
      if (process.env.AGENT !== 'first') process.exit(42);
      fs.writeSync(0, ${JSON.stringify(JSON.stringify({ target, userId }))});
      process.exit(${status});
    `);
    assert.equal(await supervise(entry, env, root), status ? 1 : 0);
  }
  assert.equal(logs.length, 2);
  assert.doesNotMatch(logs.join(' '), /missing|first-only|456/);
  await assert.rejects(supervise(entry, { ...env, pm_id: '0;exit' }, root), /Expected PM2/);
});

test('a worker repeatedly requesting its own restart is bounded', async t => {
  const { root, entry, env } = fixture(t);
  t.mock.method(console, 'error', () => {});
  fs.writeFileSync(entry, `
    import fs from 'node:fs';
    fs.appendFileSync('runs', 'x');
    if (fs.statSync('runs').size > 4) process.exit(42);
    fs.writeSync(0, JSON.stringify({ target: 'first', userId:'123' }));
    process.exit(${SWITCH_EXIT});
  `);
  assert.equal(await supervise(entry, env, root), 1);
  assert.equal(fs.readFileSync(path.join(root, 'runs'), 'utf8'), 'xxxx');
});

test('shutdown forwards the signal and ignores pending switch requests', {
  skip: process.platform === 'win32',
}, async t => {
  const { root, entry, env } = fixture(t);
  fs.writeFileSync(entry, `
    import fs from 'node:fs';
    setTimeout(() => process.exit(23), 10000);
    process.on('SIGTERM', () => {
      fs.writeFileSync('stopped', 'ok');
      fs.writeSync(0, JSON.stringify({ target: '', userId: '123' }));
      process.exit(${SWITCH_EXIT});
    });
    fs.writeFileSync('ready', 'ok');
  `);
  const before = process.listeners('SIGTERM');
  const result = supervise(entry, env, root);
  const stop = process.listeners('SIGTERM').find(handler => !before.includes(handler));
  assert.ok(stop);
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(path.join(root, 'ready')) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  stop('SIGTERM');
  assert.equal(await result, 0);
  assert.equal(fs.readFileSync(path.join(root, 'stopped'), 'utf8'), 'ok');
  assert.deepEqual(process.listeners('SIGTERM'), before);
});
