import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createPermissionHandler } from '../src/core/permissions.js';
import { storageRoot, workspacePath } from '../src/core/workspace_paths.js';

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
  const write = async (fileName: string) => check({ kind: 'write', fileName, diff: '', intention: '' }, { sessionId: 'test' });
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
