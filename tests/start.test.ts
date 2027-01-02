import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { localVoiceModel } from '../src/core/voice_model.js';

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

test('voice startup passes the silence setting to both modes and registers recordings only locally', {
  skip: process.platform !== 'linux',
}, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-start-voice-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(root, '.kaede', 'kaede-voice');
  const model = path.join(root, '.voice/irodori');
  const input = path.join(root, '.voice/references');
  for (const dir of [state, model, input]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(state, '.env'), 'DISCORD_BOT_TOKEN=test-only');
  fs.writeFileSync(path.join(input, '春の声.wav'), 'test');
  const voice = { VOICE_ENABLED: '1', VOICE_SILENCE_MS: '400', VOICE_LOCAL_MODEL: 'pdd4' };
  fs.writeFileSync(path.join(model, localVoiceModel(voice).file), 'model');
  fs.writeFileSync(path.join(model, 'irodori-cpu'), `#!/bin/sh
    [ "$1" = voice ] && [ -z "$DISCORD_BOT_TOKEN" ] || exit 1
    [ "$(cat "$3")" = model ] || exit 1
    printf GGUFtest > "$5"
  `, { mode: 0o700 });
  const preload = 'data:text/javascript,' + encodeURIComponent(`
    import fs from 'node:fs';
    process.execve = (file, args, env) => {
      const refs = JSON.parse(env.KAEDE_VOICE_REFERENCES || '{}');
      if (env.VOICE_LOCAL_MODEL) console.log(env.VOICE_LOCAL_MODEL);
      if (env.VOICE_SILENCE_MS) console.log(env.VOICE_SILENCE_MS);
      for (const [name, path] of Object.entries(refs)) console.log(name, fs.readFileSync(path, 'utf8'));
      process.exit(0);
    };
  `);
  function start(policy: object) {
    fs.writeFileSync(path.join(state, 'policy.json'), JSON.stringify(policy));
    const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'),
      '--import', preload, path.resolve('src/index.ts'), 'kaede-voice'], {
      cwd: root, env: { PATH: process.env.PATH, HOME: root, KAEDE_VOICE_REFERENCES: 'untrusted' },
      encoding: 'utf8', timeout: 15000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  assert.equal(start({}), '');
  assert.equal(start({ ...voice, VOICE_ENABLED: '0' }), '');
  assert.equal(start({ ...voice, VOICE_API_BASE_URL: 'https://voice.invalid/v1' }), '400\n');
  assert.ok(!fs.existsSync(path.join(model, 'references')));
  assert.match(start(voice), /^pdd4\n400\n春の声 GGUFtest$/m);
});
