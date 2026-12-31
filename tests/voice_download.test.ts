import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';

const skip = process.platform !== 'linux';

function downloader(t: TestContext) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-download-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const sha = createHash('sha256').update('model').digest('hex');
  const script = `
    set -euo pipefail
    source "$1"
    : > calls
    curl() {
      printf '%s\\n' "$*" >> calls
      printf '%s' "$BODY" > decoder.bin.part
      if [[ " $* " == *" --ipv4 "* ]]; then return "$IPV4_STATUS"; fi
      return "$STATUS"
    }
    download https://huggingface.co/model decoder.bin "$2" || exit $?
  `;
  const run = (status: number, { ipv4 = status, body = 'model', doh = '' } = {}) =>
    promisify(execFile)('bash', ['-c', script, 'test', path.resolve('voice/download.sh'), sha], {
      cwd, env: { PATH: process.env.PATH, STATUS: String(status), IPV4_STATUS: String(ipv4), BODY: body, VOICE_SETUP_DOH_URL: doh },
    });
  const calls = () => fs.readFileSync(path.join(cwd, 'calls'), 'utf8').trim().split('\n').filter(Boolean);
  const file = path.join(cwd, 'decoder.bin');
  return { run, calls, file };
}

test('voice downloads retry a failed dual-stack lookup over IPv4 and reuse the verified file', { skip }, async t => {
  const { run, calls, file } = downloader(t);
  const { stderr } = await run(6, { ipv4: 0 });
  assert.match(stderr, /decoder\.bin.*IPv4/);
  const [first] = calls();
  assert.doesNotMatch(first, /--ipv4|--doh-url/);
  assert.deepEqual(calls(), [first, `--ipv4 ${first}`]);
  assert.equal(fs.readFileSync(file, 'utf8'), 'model');
  await run(6);
  assert.deepEqual(calls(), []);
});

test('voice downloads report the final error and only retry DNS failures over IPv4', { skip }, async t => {
  const { run, calls, file } = downloader(t);
  await assert.rejects(run(6), { code: 6, stderr: /decoder\.bin.*\n.*VOICE_SETUP_DOH_URL/ });
  assert.equal(calls().length, 2);
  await assert.rejects(run(6, { ipv4: 22 }), { code: 22, stderr: /curl 22/ });
  assert.equal(calls().length, 2);
  await assert.rejects(run(22, { ipv4: 0 }), { code: 22 });
  assert.equal(calls().length, 1);
  assert.equal(fs.existsSync(file), false);
});

test('IPv4 retry preserves explicit DNS over HTTPS and rejects a bad checksum', { skip }, async t => {
  const { run, calls, file } = downloader(t);
  const doh = 'https://dns.example/dns-query';
  await assert.rejects(run(6, { ipv4: 0, body: 'broken', doh }), { code: 1 });
  assert.equal(calls().length, 2);
  for (const call of calls()) assert.ok(call.includes(`--doh-url ${doh}`));
  assert.equal(fs.existsSync(file), false);
  await run(0);
  assert.equal(calls().length, 1);
});
