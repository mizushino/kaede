import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('start selects the requested bot, preserving AGENT and PM2 worker selection as fallbacks', {
  skip: process.platform !== 'linux',
}, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-start-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const id of ['kaede-voice', 'other']) {
    const state = path.join(root, '.kaede', id);
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'policy.json'), '{}');
    fs.writeFileSync(path.join(state, '.env'), 'DISCORD_BOT_TOKEN=test-' + id);
  }

  // Inspect the environment at the isolation boundary without connecting to Discord.
  const preload = 'data:text/javascript,' + encodeURIComponent(`
    process.execve = (file, args, env) => {
      if (env.DISCORD_BOT_TOKEN !== 'test-' + env.AGENT) throw new Error('Wrong bot credentials');
      console.log(env.AGENT);
      process.exit(0);
    };
  `);
  function start(args: string[], env: NodeJS.ProcessEnv = {}, status = 0) {
    const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'),
      '--import', preload, path.resolve('src/index.ts'), ...args], {
      cwd: root, env: { PATH: process.env.PATH, HOME: root, ...env }, encoding: 'utf8', timeout: 15000,
    });
    assert.ifError(result.error);
    const output = (result.stdout + result.stderr).trim();
    assert.equal(result.status, status, output);
    return output;
  }

  assert.equal(start(['kaede-voice']), 'kaede-voice');
  assert.equal(start(['kaede-voice'], { AGENT: 'other' }), 'kaede-voice');
  assert.equal(start([], { AGENT: 'other' }), 'other');
  assert.equal(start(['--kaede-worker'], { pm_id: '0', AGENT: 'other' }), 'other');
  const help = start(['--help']);
  assert.match(help, /npm run start -- Bot名/);
  assert.match(help, /npm run list/);
  assert.equal(start([], {}, 1), help);
  assert.equal(start(['--kaede-worker'], { AGENT: 'other' }, 1), help);
  assert.equal(start(['../bad'], { AGENT: 'other' }, 1), help);
  assert.equal(start(['kaede-voice', 'other'], {}, 1), help);
});
