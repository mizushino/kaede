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
