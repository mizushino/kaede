import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

test('ASR worker isolates speakers, finalizes once and retains offline support without streaming graphs', {
  skip: process.platform !== 'linux',
}, () => {
  execFileSync('/usr/bin/python3', ['-I', '-S', '-B', 'tests/fixtures/voice_asr.py']);
});
