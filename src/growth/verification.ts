import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { control, retry, timeout } from './control.js';
import { loadGrowthPreferences, validateGrowthEdit } from './materials.js';
import { reviewProposal } from './review.js';
import { archiveDir } from './maintenance.js';
import { recordAction, digest, previouslyFailed, remember } from './strategy.js';
import { validatePath, secrets, writeFile, type Snapshot } from './snapshot.js';
import type { Edit, Options } from './proposal.js';

const run = promisify(execFile);
const guard = fileURLToPath(new URL('../../scripts/restrict-writes.py', import.meta.url));
class VerificationUnavailable extends Error {
  constructor() { super('Isolated verification unavailable'); }
}
const code = /\.[cm]?[jt]s$/i;
export type Candidate = { edit: Edit; content: string; fingerprint: string; size: number; ms: number };

// A patch has one identity across deployments. A failed experiment also
// depends on the test(s) used to evaluate it. Never store their source.
function trialId(fingerprint: string, test?: string) {
  return test ? digest(JSON.stringify([fingerprint, test])) : fingerprint;
}

// Run only in a disposable snapshot. Keep Node's child-process permission off
// even when running the whole suite, and never forward test output to the bot.
export async function checkInSandbox(dir: string, regression?: string, limitMs = 120_000): Promise<boolean> {
  if (process.platform !== 'linux' || (regression !== undefined && !/^tests\/[\w-][\w.-]*\.[cm]?[jt]s$/.test(regression))) {
    throw new VerificationUnavailable();
  }
  const deadline = timeout(limitMs);
  const signal = control()?.guard?.signal;
  // Stop Node's module lookup at the snapshot boundary. Without this it
  // attempts to read the host application's package.json above the workspace.
  const manifest = path.join(dir, 'package.json');
  const created = await fs.writeFile(manifest, '{}', { flag: 'wx' }).then(() => true, error => {
    if (error.code === 'EEXIST') return false;
    throw new VerificationUnavailable();
  });
  let report: string;
  try {
    const { stdout } = await run('/usr/bin/python3', [
      '-I', '-S', '-B', guard, JSON.stringify({ growthTest: true }), process.execPath,
      '--permission', '--allow-fs-read=.', '--no-addons', '--disable-sigusr1',
      '--openssl-config=/dev/null', '--disable-wasm-trap-handler', '--max-old-space-size=256',
      '--v8-pool-size=2', '--test', '--test-isolation=none', '--test-reporter=tap',
      ...(regression ? [regression] : []),
    ], { cwd: dir, env: {}, timeout: deadline, signal, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 });
    report = stdout;
  } catch (err) {
    control()?.remaining();
    // Guard and Node startup errors can also exit with code 1. Only accept
    // a failure reported by the test runner as evidence of a regression.
    const failure = err as { code?: number; stdout?: string };
    if (failure.code === 1 && /^# fail [1-9]\d*$/m.test(failure.stdout ?? '')) return false;
    throw new VerificationUnavailable();
  } finally {
    if (created) await fs.unlink(manifest);
  }
  if (!/^# fail 0$/m.test(report) || (regression && !/^# tests [1-9]\d*$/m.test(report))) {
    throw new VerificationUnavailable();
  }
  return true;
}

async function prepare(dir: string, snapshot: Snapshot, edit: Edit) {
  const { sources, modes } = snapshot;
  const { file, find, replace, test } = edit;
  const creating = !modes.has(file);
  await validatePath(dir, file, creating);
  const original = sources[file];
  if (file.startsWith(archiveDir) || (creating ? find !== '' : original === undefined || !find || original.split(find).length !== 2)) {
    throw new Error('Invalid workspace edit');
  }
  const content = creating ? replace : original.replace(find, () => replace);
  if (!content || content === original || /\x00/.test(content) || secrets.test(file + '\n' + content + '\n' + (test ?? ''))) {
    throw new Error('Invalid workspace content');
  }
  reviewProposal(file, content, test);
  validateGrowthEdit(file, content);
  if (/\.json$/i.test(file)) JSON.parse(content);
  if (code.test(file) && !test) throw new Error('Regression test required');
  return content;
}

export async function compete(dir: string, snapshot: Snapshot, edits: Edit[], options: Options, env: NodeJS.ProcessEnv) {
  const { base } = snapshot;
  const run = control();
  const task = options.task ?? 'owner';
  // This ranks passing candidates only. Eligibility and owner checks are independent.
  const evaluation = env.GROWTH_EVALUATION?.trim() || loadGrowthPreferences(env)?.evaluation;
  const check = options.check ?? checkInSandbox;
  const prepared: Candidate[] = [];
  const seen = new Set<string>();
  let failure: unknown = new Error('No new candidate');
  function record(edit: Edit, id: string, result: 'invalid' | 'reproduce' | 'regression' | 'passed', ms = 0) {
    recordAction(id, edit.action ?? (edit.file.endsWith('.md') ? 'docs' : edit.find ? 'fix' : 'feature'));
    remember(base, id, task, result, ms);
  }
  for (const edit of edits) {
    const fingerprint = digest(JSON.stringify([edit.file, edit.find, edit.replace]));
    const trial = trialId(fingerprint, edit.test);
    if (seen.has(fingerprint) || previouslyFailed(base, fingerprint, trial)) continue;
    try {
      const content = await prepare(dir, snapshot, edit);
      if (options.project?.tool && (!/^functions\/[a-zA-Z][\w-]*\.ts$/.test(edit.file) || edit.find ||
          !/export\s+function\s+createTools\s*\(/.test(content) || !/handler/.test(edit.test ?? ''))) {
        throw new Error('Invalid tool proposal');
      }
      const size = Buffer.byteLength(edit.find) + Buffer.byteLength(edit.replace);
      seen.add(fingerprint);
      prepared.push({ edit, content, fingerprint, size, ms: 0 });
    } catch (err) {
      failure = err;
      record(edit, trial, 'invalid');
    }
  }
  if (!prepared.length) throw failure;
  // Every alternative must solve the same problem under the same tests.
  if (new Set(prepared.map(c => c.edit.file)).size !== 1) throw new Error('Expected alternatives for one file');
  const tests = new Map<string, string>();
  for (const text of new Set(prepared.map(c => c.edit.test))) {
    if (!text) continue;
    const regression = 'tests/learned-' + randomUUID() + '.test.ts';
    await validatePath(dir, regression, true);
    tests.set(regression, text);
  }
  if (options.project?.tool) {
    // Add a contract test independent of the model's own examples. It runs
    // in the same isolated environment and is retained with the proposal.
    const name = 'tests/tool-' + randomUUID() + '.test.ts';
    await validatePath(dir, name, true);
    tests.set(name, [
      "import assert from 'node:assert/strict';",
      "import { createTools } from '../" + prepared[0].edit.file + "';",
      'const tools = createTools({});',
      'assert.ok(Array.isArray(tools) && tools.length > 0);',
      'assert.equal(new Set(tools.map(t => t.name)).size, tools.length);',
      'for (const t of tools) {',
      '  assert.match(t.name, /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);',
      "  assert.ok(typeof t.description === 'string' && t.description.trim());",
      "  assert.equal(t.parameters.type, 'object');",
      "  assert.equal(typeof t.handler, 'function');",
      '}',
    ].join('\n'));
  }
  // Competing patches run against the same suite. Ignore random filenames
  // and ordering when deciding whether that exact trial already failed.
  const suite = tests.size ? digest(JSON.stringify([...tests.values()].sort())) : undefined;
  const candidates = prepared.filter(c => !previouslyFailed(base, c.fingerprint, trialId(c.fingerprint, suite)));
  if (!candidates.length) throw failure;
  run?.charge({ experiments: candidates.length });
  const tmp = await fs.mkdtemp(path.join(dir, '.git', 'growth-check-'));
  const results: Candidate[] = [];
  const scores: string[] = [];
  const evaluate = (cwd: string, test?: string) => retry(() => check(cwd, test));
  let baselineMs = 0;
  try {
    if (tests.size) {
      if (Object.keys(snapshot.sources).length !== snapshot.modes.size) throw new Error('Incomplete test snapshot');
      const original = path.join(tmp, 'baseline');
      await fs.mkdir(original);
      for (const [file, text] of Object.entries(snapshot.sources)) {
        if (!file.startsWith(archiveDir)) await writeFile(original, file, text);
      }
      const started = performance.now();
      if (!await evaluate(original)) {
        remember(base, '', task, 'baseline');
        throw new Error('Baseline failed');
      }
      baselineMs = Math.round(performance.now() - started);
      for (const [file, text] of tests) {
        await writeFile(original, file, text);
        if (await evaluate(original, file)) {
          for (const c of prepared.filter(c => c.edit.test === text)) {
            record(c.edit, trialId(c.fingerprint, text), 'reproduce');
          }
          throw new Error('Test does not reproduce failure');
        }
      }
    }
    for (const [i, c] of candidates.entries()) {
      const started = performance.now();
      let passed = 0;
      if (tests.size) {
        const work = path.join(tmp, String(i));
        await fs.cp(path.join(tmp, 'baseline'), work, { recursive: true });
        await writeFile(work, c.edit.file, c.content);
        for (const test of tests.keys()) if (await evaluate(work, test)) passed++;
        if (passed === tests.size && await evaluate(work)) passed++;
      }
      c.ms = Math.round(performance.now() - started);
      const valid = !tests.size || passed === tests.size + 1;
      const label = tests.size ? passed + '/' + (tests.size + 1) + '・' + c.ms + 'ms' : c.size + 'B';
      scores.push('案' + (i + 1) + ' ' + label);
      record(c.edit, valid ? c.fingerprint : trialId(c.fingerprint, suite), valid ? 'passed' : 'regression', c.ms);
      if (valid) results.push(c);
    }
  } catch (err) {
    if (err instanceof VerificationUnavailable) {
      remember(base, '', task, 'unavailable');
    }
    throw err;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
  if (!results.length) throw new Error('Candidate failed');
  const speed = tests.size && evaluation === 'speed';
  results.sort((a, b) => speed ? a.ms - b.ms || a.size - b.size : a.size - b.size || a.ms - b.ms);
  const summary = (winner: Candidate) => (tests.size ? '元のテスト一式 ' + baselineMs + 'ms・' : '') + scores.join('、') +
    ' → 案' + (candidates.indexOf(winner) + 1) + 'を選択';
  return { results, tests, summary };
}
