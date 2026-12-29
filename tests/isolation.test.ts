import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createPermissionHandler } from '../src/core/permissions.js';
import { storageRoot, workspacePath } from '../src/core/workspace_paths.js';
import { checkInSandbox } from '../src/growth/verification.js';

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'workspace');
  const core = path.join(dir, 'core');
  fs.mkdirSync(workspace);
  fs.mkdirSync(core);
  fs.writeFileSync(path.join(core, 'file'), 'original');
  fs.symlinkSync(core, path.join(workspace, 'link'));
  return { dir, workspace, core };
}

test('direct file guards reject escapes even with wildcard permissions', async t => {
  const { workspace, core } = fixture(t);
  fs.linkSync(path.join(core, 'file'), path.join(workspace, 'hardlink'));
  assert.throws(() => storageRoot('.'));
  assert.throws(() => storageRoot('src/core'));
  const check = createPermissionHandler({} as never, { approveAll: true, autoApprove: new Set(), approvalTimeoutMs: 1 }, workspace);
  const write = async (fileName: string) => check({
    kind: 'write', fileName, diff: '', intention: '', canOfferSessionApproval: false,
  }, { sessionId: 'test' });
  for (const target of ['../core/file', '.git/config', 'link/file', 'hardlink', path.join(core, 'file')]) {
    assert.throws(() => workspacePath(workspace, target));
    assert.equal((await write(target)).kind, 'reject');
  }
  assert.equal((await write('functions/new.ts')).kind, 'approve-once');
});

test('Linux launch policy is inherited by subprocesses and protects files outside the workspace', {
  skip: process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch),
}, t => {
  const { dir, workspace, core } = fixture(t);
  const probe = path.join(dir, 'probe.ts');
  fs.writeFileSync(probe, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { execFileSync } from 'node:child_process';
    const work = process.env.WORKSPACE_DIR!;
    const outside = work + '/../core';
    assert.equal(process.env.OTHER_BOT_TOKEN, undefined);
    assert.equal(process.env.HOME, process.env.CONFIG_DIR + '/home');
    assert.throws(() => fs.readFileSync(outside + '/file'), { code: 'EACCES' });
    assert.throws(() => fs.readFileSync(work + '/link/file'), { code: 'EACCES' });
    assert.throws(() => fs.readdirSync(outside), { code: 'EACCES' });
    assert.throws(() => execFileSync('cat', [outside + '/file'], { stdio: 'pipe' }));
    fs.writeFileSync(work + '/allowed', 'ok');
    fs.writeFileSync(process.env.TMPDIR + '/temp', 'ok');
    assert.throws(() => fs.writeFileSync(outside + '/file', 'bad'), { code: 'EACCES' });
    assert.throws(() => fs.truncateSync(work + '/link/file'), { code: 'EACCES' });
    assert.throws(() => fs.unlinkSync(outside + '/file'), { code: 'EACCES' });
    assert.throws(() => execFileSync('/bin/sh', ['-c', 'echo bad > "$TEST_CORE/child"'], { stdio: 'pipe' }));
    execFileSync('git', ['init', '-q', work]);
  `);
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    "import { launchRestricted } from './src/core/isolation.ts'; launchRestricted(process.env.TEST_ENTRY);"], {
    env: { PATH: process.env.PATH, HOME: dir, OTHER_BOT_TOKEN: 'private', WORKSPACE_DIR: workspace, CONFIG_DIR: path.join(dir, 'state'),
      TEMPORARY_DIR: path.join(dir, 'temp'), TEST_CORE: core, TEST_ENTRY: probe },
  });
  assert.equal(fs.readFileSync(path.join(workspace, 'allowed'), 'utf8'), 'ok');
  assert.deepEqual(fs.readdirSync(core), ['file']);
  assert.equal(fs.readFileSync(path.join(core, 'file'), 'utf8'), 'original');
});

test('growth tests can only read their snapshot and cannot write, spawn or open a socket', {
  skip: process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch),
}, async t => {
  const { dir, workspace, core } = fixture(t);
  // Module discovery must stop before reaching an inaccessible package above the test copy.
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const env = process.env;
  process.env = { ...env, GROWTH_TEST_SENTINEL: 'private' };
  t.after(() => { process.env = env; });
  fs.mkdirSync(path.join(workspace, 'tests'));
  fs.writeFileSync(path.join(workspace, 'input.txt'), 'fixture');
  const probe = 'tests/probe.test.ts';
  fs.writeFileSync(path.join(workspace, probe), `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { execFileSync } from 'node:child_process';
    import { createConnection } from 'node:net';
    const denied = (error: NodeJS.ErrnoException) =>
      ['ERR_ACCESS_DENIED', 'EPERM', 'EACCES'].includes(error.code ?? '');
    assert.equal(process.env.GROWTH_TEST_SENTINEL, undefined);
    assert.equal(fs.readFileSync('input.txt', 'utf8'), 'fixture');
    assert.throws(() => fs.readFileSync(${JSON.stringify(path.join(core, 'file'))}), denied);
    assert.throws(() => fs.writeFileSync('input.txt', 'changed'), denied);
    assert.throws(() => execFileSync('/usr/bin/true'), denied);
    await assert.rejects(new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port: 0 });
      socket.once('error', reject);
      socket.once('connect', () => { socket.destroy(); resolve(); });
    }), denied);
  `);
  assert.equal(await checkInSandbox(workspace, probe), true);
  assert.equal(fs.readFileSync(path.join(workspace, 'input.txt'), 'utf8'), 'fixture');
  assert.ok(!fs.existsSync(path.join(workspace, 'package.json')));
  fs.writeFileSync(path.join(workspace, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(workspace, probe), "throw new Error('expected test failure');");
  assert.equal(await checkInSandbox(workspace), false);
  assert.equal(fs.readFileSync(path.join(workspace, 'package.json'), 'utf8'), '{"type":"module"}');
  fs.writeFileSync(path.join(workspace, probe), 'process.exit(1);');
  await assert.rejects(checkInSandbox(workspace, probe), /verification unavailable/);
  await assert.rejects(checkInSandbox(workspace, '../core/file'), /verification unavailable/);
  await assert.rejects(checkInSandbox(workspace, probe, 1), /verification unavailable/);
});

test('restricted CLI trains through the local provider and shares the daily experiment limit with a new process', {
  skip: process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch),
}, t => {
  const { dir } = fixture(t);
  const env = { PATH: process.env.PATH, HOME: dir, AGENT: 'train' };
  const state = path.join(dir, '.kaede', env.AGENT);
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, '.env'), 'CODEX_API_KEY=test-codex');
  fs.writeFileSync(path.join(state, 'policy.json'), JSON.stringify({
    AGENT_PROVIDER: 'codex', AGENT_MODEL: 'growth-model',
    CODEX_BASE_URL: 'https://codex.invalid', CODEX_PATH: path.resolve('tests/fixtures/growth-cli.mjs'),
    GROWTH_MAX_RETRIES: '0', GROWTH_MAX_EXPERIMENTS: '1',
  }));
  // Load the temporary bot's settings, then enter the application directory
  // so Landlock can mount the real runtime and its dependencies.
  const before = path.join(dir, 'load.mjs');
  fs.writeFileSync(before, "import '" + new URL('../src/load-env.ts', import.meta.url).href +
    "';process.chdir(" + JSON.stringify(process.cwd()) + ")");
  const cli = (command: string) => execFileSync(process.execPath, ['--import', import.meta.resolve('tsx'),
    '--import', before, path.resolve('src/growth-cli.ts'), command],
    { cwd: dir, env, encoding: 'utf8', timeout: 25000 });
  assert.match(cli('train'), /採用見送り/);
  assert.match(cli('train'), /本日は実施済み/);
  assert.match(cli('progress'), /会話の確認テスト/);
  const settings = path.join(state, 'policy.json');
  const policy = JSON.parse(fs.readFileSync(settings, 'utf8'));
  fs.writeFileSync(settings, JSON.stringify({ ...policy, GROWTH_SOURCE_ENABLED: '1' }));
  const report = cli('doctor');
  assert.match(report, /本日残り 実験 0件/);
  assert.match(report, /✅ 自己改修の隔離テスト環境/);
  assert.doesNotMatch(report, /Docker/);
});
