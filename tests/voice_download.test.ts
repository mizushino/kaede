import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

test('voice downloads diagnose DNS failures and use DNS over HTTPS only on request', {
  skip: process.platform !== 'linux',
}, async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-download-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const sha = createHash('sha256').update('model').digest('hex');
  const script = `
    set -euo pipefail
    source "$1"
    curl() {
      printf '%s\\n' "$@" >> calls
      printf '%s' "$BODY" > decoder.bin.part
      return "$STATUS"
    }
    download https://huggingface.co/model decoder.bin "$2" || exit $?
  `;
  const run = (status: number, body: string, doh?: string) => promisify(execFile)('bash',
    ['-c', script, 'test', path.resolve('voice/download.sh'), sha], {
      cwd, env: { PATH: process.env.PATH, STATUS: String(status), BODY: body, VOICE_SETUP_DOH_URL: doh },
    });
  const calls = () => fs.readFileSync(path.join(cwd, 'calls'), 'utf8');
  const file = path.join(cwd, 'decoder.bin');

  await assert.rejects(run(6, 'model'), { code: 6, stderr: /decoder\.bin.*\n.*VOICE_SETUP_DOH_URL/ });
  assert.doesNotMatch(calls(), /--doh-url/);
  assert.equal(fs.existsSync(file), false);

  const dns = 'https://dns.example/dns-query';
  await assert.rejects(run(0, 'broken', dns), { code: 1 });
  assert.equal(fs.existsSync(file), false);
  await run(0, 'model', dns);
  assert.ok(calls().includes(`--doh-url\n${dns}\n`));
  assert.equal(fs.readFileSync(file, 'utf8'), 'model');
  const before = calls();
  await run(6, '');
  assert.equal(calls(), before);
});
