import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { defaultVoiceModel, localVoiceModel } from '../src/core/voice_model.js';
import { prepareVoiceReferences } from '../src/discord/voice/references.js';

const skip = process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch);

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-references-'));
  const env = process.env;
  process.env = { ...env, PATH: root, DISCORD_BOT_TOKEN: 'must-not-inherit' };
  t.after(() => {
    process.env = env;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const source = path.join(root, '.voice/references');
  const model = path.join(root, '.voice/irodori');
  const cache = path.join(model, 'references');
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(model);
  fs.writeFileSync(path.join(model, defaultVoiceModel.file), 'model');
  const encoder = path.join(model, 'irodori-cpu');
  fs.writeFileSync(encoder, `#!/bin/sh
set -eu
[ -z "\${DISCORD_BOT_TOKEN-}" ] && [ "$1" = voice ] && [ "$2" = --model ] || exit 1
[ "$(cat "$3")" = model ]
[ "$(cat "$4")" != broken ] || { echo 'private-error' >&2; exit 1; }
printf GGUF > "$5"
cat "$4" >> "$5"
`, { mode: 0o700 });
  const decoder = `#!/bin/sh
set -eu
[ -z "\${DISCORD_BOT_TOKEN-}" ]
case " $* " in *" -protocol_whitelist file -f "*) ;; *) exit 1;; esac
while [ "$1" != -f ]; do shift; done
format=$2
while [ "$1" != -i ]; do shift; done
src=$2
while [ "$#" -gt 1 ]; do shift; done
printf "%s:" "$format" > "$1"
cat "$src" >> "$1"
`;
  const put = (name: string, content = name) => fs.writeFileSync(path.join(source, name), content);
  const warnings: string[] = [];
  const prepare = () => prepareVoiceReferences(root, message => warnings.push(message));
  return { root, source, cache, decoder, put, prepare, warnings };
}

test('local WAV conversion needs no ffmpeg and caches only unchanged, intact voices', { skip }, async t => {
  const { root, source, cache, put, prepare, warnings } = fixture(t);
  put('unrelated.txt');
  assert.deepEqual(Object.keys(await prepare()), []);
  assert.ok(!fs.existsSync(cache));
  put('葵 01.WAV', 'sample');
  const [first, second] = await Promise.all([prepare(), prepare()]);
  assert.deepEqual(first, second);
  const file = first['葵 01'];
  assert.match(path.basename(file), /^[a-f0-9]{64}\.voice\.gguf$/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'GGUFsample');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const inode = fs.statSync(file).ino;
  assert.deepEqual(await prepare(), first);
  assert.equal(fs.statSync(file).ino, inode);
  fs.writeFileSync(file, 'GGUFdamage');
  assert.deepEqual(await prepare(), first);
  assert.equal(fs.readFileSync(file, 'utf8'), 'GGUFsample');
  put('葵 01.WAV', 'second');
  const updated = await prepare();
  assert.notEqual(updated['葵 01'], file);
  assert.equal(fs.readFileSync(file, 'utf8'), 'GGUFsample');
  fs.unlinkSync(path.join(source, '葵 01.WAV'));
  assert.deepEqual(Object.keys(await prepare()), []);
  assert.deepEqual(warnings, []);
  assert.equal(fs.readdirSync(cache).some(n => n.startsWith('.stage-')), false);
  assert.equal(fs.existsSync(path.join(root, '.voice/venv')), false);
});

test('the two local models cache the same recording independently and reuse it on switching back', { skip }, async t => {
  const { root, put, prepare } = fixture(t);
  const env = { VOICE_LOCAL_MODEL: 'pdd4' };
  fs.writeFileSync(path.join(root, '.voice/irodori', localVoiceModel(env).file), 'model');
  put('test.wav');
  const first = await prepare();
  const other = await prepareVoiceReferences(root, assert.fail, env);
  assert.ok(first.test && other.test);
  assert.notEqual(first.test, other.test);
  assert.deepEqual(await prepare(), first);
});

test('compressed references pin local demuxers, including the bundled FFmpeg fallback', { skip }, async t => {
  const { root, source, put, decoder, prepare, warnings } = fixture(t);
  put('おはよう.mp3');
  put('Kaede.oGg');
  put('あおい.2.m4a');
  fs.writeFileSync(path.join(root, 'ffmpeg'), decoder, { mode: 0o700 });
  const voices = await prepare();
  assert.equal(fs.readFileSync(voices['おはよう'], 'utf8'), 'GGUFmp3:おはよう.mp3');
  assert.equal(fs.readFileSync(voices.Kaede, 'utf8'), 'GGUFogg:Kaede.oGg');
  assert.equal(fs.readFileSync(voices['あおい.2'], 'utf8'), 'GGUFmov:あおい.2.m4a');

  const venv = path.join(root, '.voice/venv');
  fs.mkdirSync(path.join(venv, 'bin'), { recursive: true });
  fs.renameSync(path.join(root, 'ffmpeg'), path.join(venv, 'decoder'));
  fs.symlinkSync('../decoder', path.join(venv, 'bin/ffmpeg'));
  for (const name of fs.readdirSync(source)) fs.unlinkSync(path.join(source, name));
  put('voice1.opus');
  put('voice2.aac');
  put('voice3.flac');
  const more = await prepare();
  assert.equal(fs.readFileSync(more.voice1!, 'utf8'), 'GGUFogg:voice1.opus');
  assert.equal(fs.readFileSync(more.voice2!, 'utf8'), 'GGUFaac:voice2.aac');
  assert.equal(fs.readFileSync(more.voice3!, 'utf8'), 'GGUFflac:voice3.flac');
  assert.deepEqual(warnings, []);
});

test('invalid, duplicate and undecodable references cannot mask other names or reuse an old voice', { skip }, async t => {
  const { root, cache, source, put, decoder, prepare, warnings } = fixture(t);
  put('voice1.wav');
  put('voice2.wav');
  const { voice2 } = await prepare();
  assert.ok(voice2);
  put('voice1.mp3');
  put('voice2.wav', 'broken');
  put('voice3.wav');
  const available = await prepare();
  assert.deepEqual(Object.keys(available), ['voice3']);
  assert.match(warnings[0], /voice1.*重複/);
  assert.match(warnings[1], /voice2.*120 秒/);
  assert.doesNotMatch(warnings.join(''), /private-error|\.gguf|voice-references-/);
  assert.ok(!fs.readdirSync(cache).some(name => name.startsWith('.stage-')));
  fs.unlinkSync(path.join(source, 'voice1.wav'));
  fs.truncateSync(path.join(source, 'voice2.wav'), 64 * 1024 * 1024 + 1);
  fs.mkdirSync(path.join(root, '.voice/venv/bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'outside'), decoder, { mode: 0o700 });
  fs.symlinkSync(path.join(root, 'outside'), path.join(root, '.voice/venv/bin/ffmpeg'));
  assert.deepEqual(await prepare(), available);
  assert.match(warnings[2], /voice1.*FFmpeg.*voice:setup/);
  assert.match(warnings[3], /voice2.*64 MiB/);
});

test('reference sources and cache files reject links', { skip }, async t => {
  const { root, source, put, prepare, warnings } = fixture(t);
  const outside = path.join(root, 'outside');
  fs.writeFileSync(outside, 'unchanged');
  fs.symlinkSync(outside, path.join(source, 'voice1.wav'));
  fs.linkSync(outside, path.join(source, 'voice2.wav'));
  put('voice3.wav');
  const available = await prepare();
  assert.deepEqual(Object.keys(available), ['voice3']);
  assert.equal(warnings.length, 2);
  fs.unlinkSync(available.voice3!);
  fs.symlinkSync(outside, available.voice3!);
  assert.deepEqual(Object.keys(await prepare()), []);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'unchanged');
});

test('voice names preserve case and punctuation, normalize Unicode and reject ambiguous or unsafe names', { skip }, async t => {
  const { put, prepare, warnings } = fixture(t);
  for (const name of ['a', 'A', '__proto__', 'constructor', 'test=(a)', 'か\u3099', 'は\u309A', 'ぱ', 'custom', 'private\nlog']) {
    put(name + '.wav', 'same');
  }
  const voices = await prepare();
  assert.equal(Object.getPrototypeOf(voices), null);
  assert.deepEqual(Object.keys(voices), ['A', '__proto__', 'a', 'constructor', 'test=(a)', 'が']);
  assert.equal(new Set(Object.values(voices)).size, 1);
  assert.equal(warnings.length, 3);
  assert.match(warnings.join(''), /ぱ.*重複/);
  assert.doesNotMatch(warnings.join(''), /private|\n/);
});

test('a large set of names remains within the startup environment limit', { skip }, async t => {
  const { put, prepare, warnings } = fixture(t);
  for (let i = 0; i < 500; i++) put('あ'.repeat(72) + String(i).padStart(3, '0') + '.wav', 'same');
  const voices = await prepare();
  assert.ok(Object.keys(voices).length > 150);
  assert.ok(Buffer.byteLength(JSON.stringify(voices)) <= 96 * 1024);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /大きすぎ/);
});
