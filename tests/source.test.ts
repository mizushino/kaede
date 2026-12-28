import { withControl } from '../src/growth/control.js';
import { growthCycle } from '../src/growth/cycle.js';
import { GrowthChannels } from '../src/growth/store.js';
import { loadGrowthConfig } from '../src/growth/runner.js';
import { practice } from '../src/growth/practice.js';
import { WorkspaceImpact } from '../src/growth/outcomes.js';
import { digest, history } from '../src/growth/strategy.js';
import { automaticRollback, inspectWorkspace } from '../src/growth/source.js';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { initWorkspace, activeRevision } from '../src/growth/workspace.js';
import { evolveSource, runWorkspaceCycle } from '../src/growth/source.js';
import { compete } from '../src/growth/verification.js';
import { usedFunction } from '../src/growth/maintenance.js';

const metrics = { requests: 6, corrections: 2, down: 1, failures: 1 };
const file = 'functions/counter.ts';
const edit = {
  file, find: 'return a - b', replace: 'return a + b',
  test: `import assert from 'node:assert/strict';
import { sum } from '../functions/counter.ts';
assert.equal(sum(2, 3), 5);`,
};
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], { cwd, encoding: 'utf8' }).trim();
}
async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kaede-source-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  git(root, 'init', '-q', '-b', 'main');
  await fs.writeFile(path.join(root, 'core.ts'), 'parent');
  git(root, 'add', 'core.ts');
  git(root, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'parent');
  const env = { WORKSPACE_DIR: path.join(root, 'workspace'), CONFIG_DIR: path.join(root, 'config'), AGENT_NAME: 'child' };
  const dir = await initWorkspace(env, 'local');
  assert.equal(git(dir, 'ls-files'), '');
  await fs.mkdir(path.join(dir, 'functions'));
  await fs.writeFile(path.join(dir, file), 'export function sum(a: number, b: number) { return a - b; }');
  git(dir, 'add', file);
  git(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'seed');
  await fs.writeFile(path.join(dir, '.env'), 'ignored');
  await fs.writeFile(path.join(dir, file), 'staged user edits');
  git(dir, 'add', file);
  return { env, root, dir, head: () => git(dir, 'rev-parse', 'growth/child') };
}

test('child reproduces a real bug, commits only the tested pair and reverts without changing parent', async t => {
  const { env, root, dir, head } = await fixture(t);
  const original = git(dir, 'rev-parse', 'main');
  const parent = git(root, 'rev-parse', 'HEAD');
  assert.notEqual(parent, original);
  const checks: boolean[] = [];
  // Only this hardcoded fixture is executed locally. Real model output always uses Docker.
  const check = async (cwd: string, regression?: string) => {
    assert.equal(await fs.stat(path.join(cwd, '.env')).catch(() => null), null);
    const files = regression ? [regression] : (await fs.readdir(path.join(cwd, 'tests')).catch(() => [])).map(f => 'tests/' + f);
    try {
      for (const f of files) execFileSync(process.execPath, ['--experimental-strip-types', f], { cwd, stdio: 'pipe' });
      checks.push(true);
      return true;
    } catch {
      checks.push(false);
      return false;
    }
  };
  await evolveSource(env, metrics, { plan: async sources => {
    assert.deepEqual(Object.keys(sources), [file]);
    return edit;
  }, check });
  assert.deepEqual(checks, [true, false, true, true]);
  const improved = head();
  assert.notEqual(improved, original);
  assert.match(git(dir, 'show', improved + ':' + file), /return a \+ b/);
  assert.equal(git(dir, 'diff', '--name-only', original, improved).split('\n').length, 2);
  assert.equal(git(root, 'rev-parse', 'HEAD'), parent);
  assert.equal(git(dir, 'show', ':' + file), 'staged user edits');
  assert.equal(await fs.readFile(path.join(dir, file), 'utf8'), 'staged user edits');
  assert.equal(git(dir, 'rev-parse', 'main'), original);
  assert.equal(git(dir, 'remote'), '');
  await evolveSource(env, metrics, { revert: true, check });
  assert.equal(git(dir, 'diff', original, head()), '');
  assert.equal(git(dir, 'rev-parse', head() + '^'), improved);
});

test('protected paths, missing reproduction, regressions and unverified push all leave child unchanged', async t => {
  const { env, head } = await fixture(t);
  const before = head();
  const plan = async () => edit;
  await assert.rejects(initWorkspace(env, 'local'));
  await assert.rejects(initWorkspace({ ...env, GROWTH_REPOSITORY: 'Mizushino/Kaede' }, 'private'), /Invalid/);
  await assert.rejects(evolveSource({ ...env, GROWTH_PUSH: '1' }, metrics, { plan }), /Unverified/);
  for (const target of ['../core.ts', '/etc/hosts', '.git/config', '.env', 'x/../core.ts', 'x\\..\\core.ts', '.github/workflows/bad.yml']) {
    await assert.rejects(evolveSource(env, metrics, { plan: async () => ({ ...edit, file: target }) }), /Invalid/);
  }
  await assert.rejects(evolveSource(env, metrics, { plan, check: async () => true }), /does not reproduce/);
  const outcomes = [true, false, true, false];
  await assert.rejects(evolveSource(env, metrics, { plan, check: async () => outcomes.shift()! }), /Candidate failed/);
  await assert.rejects(evolveSource(env, metrics, { plan, check: async () => { throw new Error('offline'); } }), /offline/);
  assert.equal(head(), before);
});

test('source experiments inherit native chat authentication even with local-only reflection', async t => {
  const { env, head } = await fixture(t);
  const before = head();
  const result = await evolveSource({
    ...env, PATH: process.env.PATH, GROWTH_REFLECT_WITH_AI: '0', GROWTH_ISSUE_TOKEN: 'not-for-sdk',
    AGENT_PROVIDER: 'codex', AGENT_MODEL: 'growth-model', CODEX_API_KEY: 'test-codex',
    CODEX_BASE_URL: 'https://codex.invalid', CODEX_PATH: fileURLToPath(new URL('fixtures/growth-cli.mjs', import.meta.url)),
  }, metrics);
  assert.equal(result, 'ワークスペース変更なし');
  assert.equal(head(), before);
});

test('workspace includes docs, prompts, settings, functions and skills without any core history', async t => {
  const { env, root, dir, head } = await fixture(t);
  const files = ['AGENTS.md', 'prompts/返信.md', 'settings.json', '.agents/skills/demo/SKILL.md', 'src/core/readme.md'];
  for (const file of files) {
    const replace = file.endsWith('.json') ? '{"a":true}' : 'version 1';
    await evolveSource(env, metrics, { plan: async () => ({ file, find: '', replace }) });
    assert.equal(git(dir, 'show', head() + ':' + file), replace);
    assert.equal(await fs.stat(path.join(dir, file)).catch(() => null), null);
  }
  await evolveSource(env, metrics, { plan: async sources => {
    assert.equal(sources['AGENTS.md'], 'version 1');
    return { file: 'AGENTS.md', find: '1', replace: '2' };
  }});
  assert.equal(git(dir, 'show', head() + ':AGENTS.md'), 'version 2');
  assert.equal(git(dir, 'log', '--format=%s').includes('parent'), false);
  assert.equal(await fs.readFile(path.join(root, 'core.ts'), 'utf8'), 'parent');
});

test('workspace rejects traversal, nested repos, untracked collisions and invalid changes', async t => {
  const { env, root, dir, head } = await fixture(t);
  const before = head();
  await fs.symlink(root, path.join(dir, 'link'));
  await fs.mkdir(path.join(dir, 'nested', '.git'), { recursive: true });
  await fs.writeFile(path.join(dir, 'local.md'), 'private');
  for (const file of ['link/core.ts', 'nested/doc.md', 'local.md', '.git/HEAD', '.env.test', '../escape', 'bad.json', 'no-test.ts']) {
    await assert.rejects(evolveSource(env, metrics, { plan: async () => ({ file, find: '', replace: 'hello' }) }));
  }
  await assert.rejects(evolveSource({ ...env, AGENT_NAME: 'sibling' }, metrics), /Wrong workspace/);
  await assert.rejects(initWorkspace({ ...env, WORKSPACE_DIR: '.' }, 'local'));
  await assert.rejects(initWorkspace({ ...env, WORKSPACE_DIR: 'src/core' }, 'local'));
  await assert.rejects(initWorkspace({ ...env, WORKSPACE_DIR: path.join(dir, 'link', 'outside') }, 'local'));
  await assert.rejects(initWorkspace(env, 'fork'));
  assert.equal(head(), before);
  assert.equal(await fs.readFile(path.join(dir, 'local.md'), 'utf8'), 'private');
});

test('reject a Git symlink before the planner sees any data, and prevent branch redirection', async t => {
  const { dir, env, root } = await fixture(t);
  const main = git(dir, 'rev-parse', 'main');
  await fs.symlink(path.join(root, 'core.ts'), path.join(dir, 'outside'));
  git(dir, 'add', 'outside');
  git(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'link');
  const plan = async () => { throw new Error('unexpected model call'); };
  await assert.rejects(evolveSource(env, metrics, { plan }), /regular workspace files/);
  git(dir, 'symbolic-ref', 'refs/heads/growth/child', 'refs/heads/main');
  await assert.rejects(evolveSource(env, metrics, { plan }), /branch in use/);
  assert.equal(git(dir, 'rev-parse', 'main^'), main);
});

test('concurrent changes cannot replace main or a newer growth commit', async t => {
  const { dir, env, head } = await fixture(t);
  const main = git(dir, 'rev-parse', 'main');
  const propose = (file: string) => ({ file, find: '', replace: 'draft' });
  await assert.rejects(evolveSource(env, metrics, { plan: async () => {
    await evolveSource(env, metrics, { plan: async () => propose('first.md') });
    return propose('second.md');
  }}), /update-ref/);
  assert.equal(git(dir, 'rev-parse', 'main'), main);
  assert.equal(git(dir, 'diff', '--name-only', main, head()), 'first.md');
});

test('autonomous exploration rotates weekly and never credits an unmerged proposal', async t => {
  const { env, dir, head } = await fixture(t);
  const before = activeRevision(env);
  assert.equal(before, git(dir, 'rev-parse', 'main'));
  const zero = { requests: 0, down: 0, corrections: 0, failures: 0 };
  const ai = { ...env, GROWTH_CHAT_URL: 'https://test.invalid', GROWTH_MODEL: 'mock' };
  const prompts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    prompts.push(JSON.parse(String(init.body)).messages[0].content);
    const edit = prompts.length === 1 ? { file: 'guide.md', find: '', replace: 'sample' } : null;
    return Response.json({ choices: [{ message: { content: JSON.stringify(edit) } }] });
  });
  const now = Date.now();
  await runWorkspaceCycle({ ...ai, GROWTH_CURIOSITY_ENABLED: '0' }, zero, now);
  assert.equal(prompts.length, 0);
  assert.match(await runWorkspaceCycle(ai, zero, now), /自主探索/);
  assert.equal(activeRevision(env), before);
  assert.notEqual(head(), before);
  await runWorkspaceCycle(ai, zero, now + 86_400_000);
  assert.equal(prompts.length, 1);
  await runWorkspaceCycle(ai, zero, now + 7 * 86_400_000);
  assert.equal(prompts.length, 2);
  assert.notEqual(prompts[0], prompts[1]);
  await runWorkspaceCycle(ai, metrics, now + 7 * 86_400_000);
  assert.doesNotMatch(prompts[2], /Explore this question/);
  git(dir, 'restore', '--staged', file);
  git(dir, 'merge', '--ff-only', 'growth/child');
  assert.equal(activeRevision(env), head());
});

test('multiple proposals compete under identical checks, failed changes are remembered and excluded', async t => {
  const { env, head } = await fixture(t);
  const worse = { ...edit, replace: 'return 42' };
  const larger = { ...edit, replace: 'return Number(a + b)' };
  let baselineAttempts = 0;
  const check = async (dir: string, test?: string) => {
    const text = await fs.readFile(path.join(dir, file), 'utf8');
    if (!test && text.includes('a - b') && ++baselineAttempts === 1) throw new Error('temporary');
    return !test || text.includes('a + b');
  };
  await withControl(env, async run => {
    const result = await evolveSource(env, metrics, { plan: async () => [worse, larger, edit], check });
    assert.match(result, /案3を選択/);
    assert.equal(baselineAttempts, 2);
    assert.match(JSON.stringify(history(run)), /検証に失敗/);
    assert.doesNotMatch(JSON.stringify(history(run)), /return 42/);
    assert.match(git(env.WORKSPACE_DIR, 'show', head() + ':' + file), /return a \+ b/);
  });
});

test('a known failing patch is not rerun on the same base after restart', async t => {
  const { env, head } = await fixture(t);
  const old = head();
  const check = t.mock.fn(async () => true);
  const attempt = () => withControl(env, () => evolveSource(env, metrics, { plan: async () => edit, check }));
  await assert.rejects(attempt(), /does not reproduce/);
  await assert.rejects(attempt(), /No new candidate/);
  assert.equal(check.mock.callCount(), 2);
  assert.equal(head(), old);
});

test('a corrected test can retry the same change after a missing test or failed reproduction', async t => {
  const { env, dir, head } = await fixture(t);
  const check = async (cwd: string, test?: string) => {
    if (!test) return true;
    const contents = await fs.readFile(path.join(cwd, test), 'utf8');
    return contents.includes('always passes') || (await fs.readFile(path.join(cwd, file), 'utf8')).includes('a + b');
  };
  const attempt = (test?: string) => withControl(env, () =>
    evolveSource(env, metrics, { plan: async () => ({ ...edit, test }), check }));
  await assert.rejects(attempt(), /Regression test required/);
  const bad = '// always passes\n' + edit.test;
  await assert.rejects(attempt(bad), /does not reproduce/);
  await assert.rejects(attempt(bad), /No new candidate/);
  await attempt(edit.test);
  assert.match(git(dir, 'show', head() + ':' + file), /a \+ b/);
});

test('a revised shared test suite permits a new trial without rerunning a failed suite in another order', async t => {
  const { env, dir, head } = await fixture(t);
  const bad = { ...edit, replace: 'return 42', test: '// invalid expectation\n' + edit.test };
  const check = async (cwd: string, test?: string) => !test ||
    !(await fs.readFile(path.join(cwd, test), 'utf8')).includes('invalid expectation') &&
    (await fs.readFile(path.join(cwd, file), 'utf8')).includes('a + b');
  const attempt = (...items: typeof edit[]) => withControl(env, () =>
    evolveSource(env, metrics, { plan: async () => items, check }));
  await assert.rejects(attempt(edit, bad), /Candidate failed/);
  await assert.rejects(attempt(bad, edit), /No new candidate/);
  await attempt(edit);
  assert.match(git(dir, 'show', head() + ':' + file), /a \+ b/);
});

test('pending deployment recovery preserves fresh source evidence until a later cycle evaluates it', async t => {
  const { env, dir, head } = await fixture(t);
  const config = { ...env, GROWTH_ENABLED: '1', GROWTH_CURIOSITY_ENABLED: '0', GROWTH_SOURCE_ENABLED: '1',
    GROWTH_ISSUES_ENABLED: '1', GROWTH_CHAT_URL: 'https://test.invalid', GROWTH_MODEL: 'mock' };
  git(dir, 'restore', '--staged', '--worktree', file);
  await withControl(config, async run => {
    await evolveSource(config, metrics, { plan: async () => ({ file: 'guide.md', find: '', replace: 'experiment' }) });
    git(dir, 'merge', '--ff-only', 'growth/child');
    run.set('pendingSmoke', head());
    run.set('checked', run.day());
  });
  const open = () => new GrowthChannels(env.CONFIG_DIR, '1', async () => null);
  const store = open().forChannel('2');
  store.record('3', '1', 'リクエスト')!.failure('tool');
  const reviewed: number[] = [], issues: number[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const input = JSON.parse(String(init.body)).messages[1].content;
    reviewed.push(JSON.parse(input).metrics.failures);
    return Response.json({ choices: [{ message: { content: 'null' } }] });
  });
  const cycle = () => growthCycle(config, loadGrowthConfig(config), open(), {
    source: runWorkspaceCycle,
    issues: async (_env, e) => { issues.push(e.failures); return 'ok'; },
    practice,
  });
  await fs.writeFile(path.join(dir, 'guide.md'), 'manual edit');
  assert.match(await cycle(), /自動復元を保留/);
  git(dir, 'restore', '--worktree', 'guide.md');
  assert.match(await cycle(), /復元しました/);
  assert.deepEqual(reviewed, []);
  await cycle();
  await cycle();
  assert.deepEqual(reviewed, [1]);
  assert.deepEqual(issues, [1, 0, 0, 0]);
});

test('automatic rollback requires deployed provenance, sample size, deterioration and a clean checkout', async t => {
  const { env, dir, head } = await fixture(t);
  git(dir, 'restore', '--staged', '--worktree', file);
  const original = activeRevision(env)!;
  await withControl(env, () => evolveSource(env, metrics, { plan: async () => ({ file: 'guide.md', find: '', replace: 'experiment' }) }));
  const changed = head();
  const impact = new WorkspaceImpact();
  const sample = (revision: string, failed: boolean) => ({
    revision, question: 'sample', at: Date.now(), id: '1', replyId: '2', correction: failed ? '訂正' : undefined,
  });
  const evaluate = () => withControl(env, () => automaticRollback(env, impact));
  impact.observe(Array.from({ length: 20 }, () => sample(original, false)));
  assert.equal(await evaluate(), undefined);
  git(dir, 'merge', '--ff-only', 'growth/child');
  impact.observe(Array.from({ length: 20 }, () => ({ ...sample(changed, false), failure: 'provider' as const })));
  assert.equal(await evaluate(), undefined, 'a provider outage is not evidence against a guide');
  impact.observe(Array.from({ length: 19 }, () => sample(changed, true)));
  assert.equal(await evaluate(), undefined);
  impact.observe([sample(changed, true)]);
  await withControl(env, async run => {
    assert.equal(await automaticRollback({ ...env, GROWTH_AUTO_ROLLBACK: '0' }, impact), undefined);
    assert.match(run.get('workspaceReview')!, /悪化.*無効/);
    assert.equal(activeRevision(env), changed);
  });
  await fs.writeFile(path.join(dir, 'guide.md'), 'owner edit');
  assert.match((await evaluate())!, /保留/);
  assert.equal(await fs.readFile(path.join(dir, 'guide.md'), 'utf8'), 'owner edit');
  git(dir, 'restore', '--worktree', 'guide.md');
  assert.match((await evaluate())!, /復元しました/);
  assert.equal(head(), activeRevision(env));
  assert.equal(git(dir, 'diff', original, head()), '');
  assert.equal(git(dir, 'rev-parse', head() + '^'), changed);
  assert.equal(await evaluate(), undefined);
  await withControl(env, async run => assert.match(run.get('workspaceReview')!, /悪化.*自動復元/));
});

test('scheduled reviews distinguish tracked use, insufficient evidence and stale archive candidates without moving files', async t => {
  const { env, dir, head } = await fixture(t);
  const config = { ...env, GROWTH_ENABLED: '1', GROWTH_SOURCE_ENABLED: '1', GROWTH_CURIOSITY_ENABLED: '0',
    GROWTH_AUTO_ROLLBACK: '0', GROWTH_STALE_DAYS: '10' };
  git(dir, 'restore', '--staged', '--worktree', file);
  const before = activeRevision(config)!;
  await withControl(config, () => evolveSource(config, metrics, {
    plan: async () => edit,
    check: async (cwd, test) => !test || (await fs.readFile(path.join(cwd, file), 'utf8')).includes('a + b'),
  }));
  const after = head();
  const impact = new WorkspaceImpact();
  const review = async (now = Date.now()) => {
    await runWorkspaceCycle(config, { requests: 0, failures: 0, down: 0, corrections: 0 }, now, impact);
    return withControl(config, async run => run.get('workspaceReview'));
  };
  assert.equal(await review(), undefined);
  git(dir, 'merge', '--ff-only', 'growth/child');
  assert.match((await review())!, /観察継続.*利用記録なし/);
  const original = process.env;
  try {
    process.env = { ...original, ...config };
    usedFunction(path.join(dir, file));
  } finally { process.env = original; }
  assert.match((await review())!, /観察継続.*標本不足/);
  for (const revision of [before, after]) {
    impact.observe(Array.from({ length: 20 }, () => ({
      id: '1', replyId: '2', question: 'private request', revision, at: Date.now(), functions: { [digest(file)]: 'passed' as const },
    })));
  }
  assert.match((await review())!, /維持/);
  const idle = await review(Date.now() + 11 * 86_400_000);
  assert.match(idle!, /アーカイブ候補/);
  assert.doesNotMatch(idle!, /private|counter|[0-9a-f]{12}/);
  assert.equal(activeRevision(config), after);
  assert.equal(head(), after);
  assert.match(await fs.readFile(path.join(dir, file), 'utf8'), /a \+ b/);
});

test('an operator revert blocks resubmission of that change after a restart', async t => {
  const { env } = await fixture(t);
  const plan = async () => ({ file: 'manual.md', find: '', replace: 'example' });
  const attempt = () => withControl(env, () => evolveSource(env, metrics, { plan }));
  await attempt();
  await withControl(env, () => evolveSource(env, metrics, { revert: true }));
  await assert.rejects(attempt(), /No new candidate/);
});

test('maintenance reports duplicates and stale files and archives reversibly on the review branch', async t => {
  const { env, dir, head } = await fixture(t);
  git(dir, 'restore', '--staged', '--worktree', file);
  await fs.copyFile(path.join(dir, file), path.join(dir, 'functions/copy.ts'));
  await fs.writeFile(path.join(dir, 'guide.md'), 'read me');
  for (const item of ['guide.md', 'functions/copy.ts']) await fs.utimes(path.join(dir, item), 1, 1);
  git(dir, 'add', 'guide.md', 'functions/copy.ts');
  git(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'docs');
  const report = await inspectWorkspace(env);
  assert.equal(report.duplicates.length, 1);
  assert.deepEqual(report.review, ['guide.md']);
  assert.ok(report.idle.includes('functions/copy.ts'));
  await evolveSource(env, metrics, { move: { file: 'functions/copy.ts', restore: false } });
  assert.deepEqual((await inspectWorkspace(env)).archived, ['functions/copy.ts']);
  assert.ok(await fs.stat(path.join(dir, 'functions/copy.ts')));
  git(dir, 'merge', '--ff-only', 'growth/child');
  await evolveSource(env, metrics, { move: { file: 'functions/copy.ts', restore: true } });
  assert.equal(git(dir, 'diff', 'main^', head()), '');
});

test('autonomous cleanup only archives stale duplicates after isolated before/after checks', async t => {
  const { env, dir, head } = await fixture(t);
  git(dir, 'restore', '--staged', '--worktree', file);
  const copy = 'functions/unused.ts';
  await fs.copyFile(path.join(dir, file), path.join(dir, copy));
  await fs.utimes(path.join(dir, copy), 1, 1);
  git(dir, 'add', copy);
  git(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'duplicate');
  const checks: boolean[] = [];
  await withControl(env, () => evolveSource(env, metrics, { exploration: 'cleanup', task: 'simplify',
    check: async work => {
      checks.push(!!await fs.stat(path.join(work, copy)).catch(() => null));
      return true;
    } }));
  assert.deepEqual(checks, [true, false]);
  assert.deepEqual((await inspectWorkspace(env)).archived, [copy]);
  await evolveSource(env, metrics, { move: { file: copy, restore: true } });
  assert.equal(git(dir, 'diff', 'main', head()), '');
});

test('a failed weekly attempt is eligible again and a successful attempt has a cooldown', async t => {
  const { env } = await fixture(t);
  const ai = { ...env, GROWTH_MAX_RETRIES: '0', GROWTH_CHAT_URL: 'https://test.invalid', GROWTH_MODEL: 'mock' };
  const zero = { requests: 0, down: 0, corrections: 0, failures: 0 };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? new Response(null, { status: 503 }) :
    Response.json({ choices: [{ message: { content: 'null' } }] }));
  await assert.rejects(runWorkspaceCycle(ai, zero), /inference failed/);
  assert.match(await runWorkspaceCycle(ai, zero), /自主探索/);
  assert.match(await runWorkspaceCycle(ai, zero), /待機中/);
  assert.equal(calls, 2);
});

test('speed policy can select the larger passing solution and the remaining budget bounds the next run', async t => {
  const { env, dir, head } = await fixture(t);
  const settings = { ...env, GROWTH_EVALUATION: 'speed', GROWTH_MAX_EXPERIMENTS: '3' };
  const fast = { ...edit, replace: 'return Number(a + b)' };
  const check = async (cwd: string, test?: string) => {
    const code = await fs.readFile(path.join(cwd, file), 'utf8');
    if (test && code.includes('return a + b')) await new Promise(resolve => setTimeout(resolve, 60));
    return !test || code.includes('a + b');
  };
  await withControl(settings, () => evolveSource(settings, metrics, { plan: async () => [edit, fast], check }));
  assert.match(git(dir, 'show', head() + ':' + file), /Number\(a \+ b\)/);
  const docs = (replace: string) => ({ file: 'note.md', find: '', replace });
  await withControl(settings, () => evolveSource(settings, metrics, { plan: async () => [docs('longer'), docs('x')] }));
  assert.equal(git(dir, 'show', head() + ':note.md'), 'longer');
  const before = head();
  const plan = t.mock.fn(async () => null);
  await assert.rejects(withControl(settings, () => evolveSource(settings, metrics, { plan })), /experiments/);
  assert.equal(plan.mock.callCount(), 0);
  assert.equal(head(), before);
});

test('workspace evaluation ranks only passing changes and always yields to administrator policy', async t => {
  const { env, dir } = await fixture(t);
  const settings = path.join(dir, 'growth/interests.json');
  await fs.mkdir(path.dirname(settings));
  const original = git(dir, 'show', 'main:' + file);
  const snapshot = { base: 'base', modes: new Map([[file, '100644']]), sources: { [file]: original } };
  const larger = { ...edit, replace: 'return Number(a + b)' };
  const broken = { ...edit, replace: 'return 0' };
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const check = async (cwd: string, test?: string) => {
    if (!test) return true;
    const code = await fs.readFile(path.join(cwd, file), 'utf8');
    elapsed += code.includes(larger.replace) ? 2 : code.includes(edit.replace) ? 10 : 1;
    return code.includes('a + b');
  };
  async function best(workspace: string, owner?: string) {
    await fs.writeFile(settings, JSON.stringify({ evaluation: workspace }));
    const result = await compete(dir, snapshot, [edit, larger, broken], { check }, { ...env, GROWTH_EVALUATION: owner });
    assert.equal(result.results.length, 2);
    return result.results[0].edit.replace;
  }
  assert.equal(await best('speed'), larger.replace);
  assert.equal(await best('speed', 'smallest'), edit.replace);
  assert.equal(await best('smallest', 'speed'), larger.replace);
  assert.equal(await best('invalid'), edit.replace);
});

import { setPaused, GrowthPaused } from '../src/growth/stop.js';

test('no proposal can land when paused during model planning', async t => {
  const { env, head } = await fixture(t);
  const prior = head();
  await assert.rejects(withControl(env, () => evolveSource(env, metrics, { plan: async () => {
    setPaused(env, true);
    setPaused(env, false);
    return { file: 'docs/notes.md', find: '', replace: 'draft' };
  }})), GrowthPaused);
  assert.equal(head(), prior);
});

test('automatic adoption requires independent checks and preserves dirty work', async t => {
  const { env, dir, head } = await fixture(t);
  const policy = {
    ...env, GROWTH_AUTO_APPLY: '1',
    GROWTH_ACCEPTANCE_JSON: JSON.stringify({ [file]: { name: 'sum', cases: [
      { args: [2, 4], expected: 6 }, { args: [0, 3], expected: 3 }, { args: [10, -1], expected: 9 },
    ] } }),
  };
  git(dir, 'restore', '--staged', '--worktree', file);
  let ownerChecks = 0;
  const check = async (cwd: string, test?: string) => {
    if (!test) return true;
    if (test.includes('acceptance')) ownerChecks++;
    try {
      execFileSync(process.execPath, [test], { cwd, stdio: 'pipe' });
      return true;
    } catch { return false; }
  };
  const result = await withControl(policy, () => evolveSource(policy, metrics, { plan: async () => edit, check }));
  assert.equal(ownerChecks, 3);
  assert.match(result, /自動採用/);
  assert.equal(activeRevision(env), head());
  assert.match(await fs.readFile(path.join(dir, file), 'utf8'), /a \+ b/);
  assert.doesNotMatch(git(dir, 'ls-files'), /acceptance/);
});

test('an owner check failure or dirty worktree keeps adoption on the review branch', async t => {
  for (const dirty of [true, false]) {
    const { env, dir, head } = await fixture(t);
    const policy = {
      ...env, GROWTH_AUTO_APPLY: '1',
      GROWTH_ACCEPTANCE_JSON: JSON.stringify({ [file]: { name: 'sum', cases: [
        { args: [2, 4], expected: 6 }, { args: [0, 3], expected: 3 }, { args: [10, -1], expected: 9 },
      ] } }),
    };
    if (!dirty) git(dir, 'restore', '--staged', '--worktree', file);
    const original = activeRevision(env);
    const check = async (cwd: string, test?: string) => {
      if (test?.includes('acceptance') && !dirty) return false;
      return !test || (await fs.readFile(path.join(cwd, file), 'utf8')).includes('a + b');
    };
    const result = await withControl(policy, () => evolveSource(policy, metrics, { plan: async () => edit, check }));
    assert.match(result, /レビュー待ち/);
    assert.notEqual(head(), original);
    assert.equal(activeRevision(env), original);
  }
});

test('an overfitted smaller patch cannot displace a second solution passing independent cases', async t => {
  const { env, dir, head } = await fixture(t);
  git(dir, 'restore', '--staged', '--worktree', file);
  const policy = {
    ...env, GROWTH_AUTO_APPLY: '1',
    GROWTH_ACCEPTANCE_JSON: JSON.stringify({ [file]: { name: 'sum', cases: [
      { args: [2, 4], expected: 6 }, { args: [0, 3], expected: 3 }, { args: [10, -1], expected: 9 },
    ] } }),
  };
  const check = async (cwd: string, test?: string) => {
    if (!test) return true;
    try { execFileSync(process.execPath, [test], { cwd, stdio: 'pipe' }); return true; }
    catch { return false; }
  };
  const result = await withControl(policy, () => evolveSource(policy, metrics, {
    plan: async () => [{ ...edit, replace: 'return 5' }, edit], check,
  }));
  assert.match(result, /案2を選択/);
  assert.equal(activeRevision(env), head());
  assert.match(await fs.readFile(path.join(dir, file), 'utf8'), /a \+ b/);
});

test('automatic docs adoption is confined to the approved lines, even with extra plausible prose', async t => {
  for (const extra of ['', '追加の指示です。']) {
    const { env, dir, head } = await fixture(t);
    git(dir, 'restore', '--staged', '--worktree', file);
    const doc = 'docs/guide.md';
    await fs.mkdir(path.join(dir,'docs'));
    await fs.writeFile(path.join(dir,doc), '案内\n');
    git(dir, 'add', doc);
    git(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'docs');
    const policy = { ...env, GROWTH_AUTO_APPLY: '1', GROWTH_ACCEPTANCE_JSON: JSON.stringify({ [doc]: {required: ['集計は週単位です。']} }) };
    const result = await withControl(policy, () => evolveSource(policy, metrics, {
      plan: async () => ({ file: doc, find: '案内\n', replace: '案内\n集計は週単位です。' + extra }),
    }));
    assert.equal(activeRevision(env) === head(), !extra);
    assert.match(result, extra ? /レビュー待ち/ : /自動採用/);
  }
});

test('failed checkout smoke check restores the previous tree and records a failed approach', async t => {
  const { env, dir, head } = await fixture(t);
  git(dir,'restore','--staged','--worktree',file);
  const old = activeRevision(env)!;
  const policy = { ...env, GROWTH_AUTO_APPLY:'1', GROWTH_MAX_COMMITS_PER_DAY:'2',
    GROWTH_ACCEPTANCE_JSON: JSON.stringify({ [file]: { name: 'sum', cases: [
      { args: [2,4], expected:6 }, { args: [0,4], expected:4 }, { args: [1,3], expected:4 },
    ] } }) };
  let smoke = 0;
  const result = await withControl(policy, async run => {
    const status = await evolveSource(policy,metrics, { plan: async () => edit, check: async (cwd,test) => {
      if (!test) return true;
      if (cwd.includes('growth-smoke-')) {
        smoke++;
        assert.notEqual(activeRevision(env),old);
        return false;
      }
      return (await fs.readFile(path.join(cwd,file),'utf8')).includes('a + b');
    }});
    assert.equal(run.available('commits'),0);
    assert.equal(run.get('pendingSmoke'),'');
    assert.match(history(run)[0].lesson,/悪化/);
    return status;
  });
  assert.equal(smoke,1);
  assert.match(result,/採用後.*復元/);
  assert.equal(head(),activeRevision(env));
  assert.equal(git(dir,'diff',old,head()),'');
  await assert.rejects(withControl(env, () => evolveSource(env, metrics, {
    plan: async () => ({ ...edit, test: '// changed test\n' + edit.test }),
    check: async () => assert.fail('a rolled-back change must stay blocked'),
  })), /No new candidate/);
});

test('a project researches committed references, proposes a change and waits for adoption across restarts', async t => {
  const { env, dir, head } = await fixture(t);
  git(dir,'restore','--staged','--worktree',file);
  await fs.mkdir(path.join(dir,'docs'));
  await fs.writeFile(path.join(dir,'docs/base.md'),'When something is uncertain ask before making changes.');
  git(dir,'add','docs');
  git(dir,'-c','user.name=fixture','-c','user.email=fixture@example.org','commit','-qm','guide');
  const ai = { ...env, GROWTH_SOURCE_ENABLED:'1', GROWTH_CHAT_URL:'https://model.invalid', GROWTH_MODEL:'test', GROWTH_MAX_RETRIES:'0' };
  const impact = new WorkspaceImpact();
  impact.observe(['1','2'].map(id => ({ id, at:Date.now(), question:'private query', replyId:id+'0',answer:'分かりません' })));
  const zero = { requests:0, failures:0, down:0, corrections:0 };
  const day = 86400000;
  const start = Date.now();
  const cycle = (i:number) => runWorkspaceCycle(ai,zero,start+day*i,impact);
  const read = () => withControl(ai,async run => JSON.parse(run.get('project')!));
  let calls = 0;
  t.mock.method(globalThis,'fetch',async (_url:string,opt:RequestInit) => {
    calls++;
    assert.doesNotMatch(String(opt.body),/private query/);
    assert.match(String(opt.body),/When something is uncertain/);
    const proposal = calls===1 ? { approach:'guide',reference:0 } : {file:'docs/help.md',find:'',replace:'Ask before making changes.'};
    return Response.json({choices:[{message:{content:JSON.stringify(proposal)}}]});
  });
  await cycle(0);
  assert.equal((await read()).stage,'research');
  await cycle(1);
  assert.equal((await read()).stage,'build');
  await cycle(1);
  assert.equal(calls,1);
  await cycle(2);
  assert.equal((await read()).sha,head());
  assert.equal((await read()).stage,'review');
  await cycle(3);
  assert.equal((await read()).stage,'review');
  git(dir,'merge','--ff-only','growth/child');
  await cycle(4);
  assert.equal((await read()).stage,'measure');
  await cycle(11);
  assert.equal((await read()).stage,'done');
  assert.match((await read()).conclusion,/不足/);
});

test('a proposed tool must pass a separate createTools contract, even when its own example passes',async t=>{
  const {env,dir,head}=await fixture(t);
  const before=head();
  const plan=async()=>({
    file:'functions/label.ts',find:'',
    replace:"export function createTools() { return [{ handler: async () => 'done' }]; }",
    test:"import { createTools } from '../functions/label.ts'; await createTools()[0].handler({});",
  });
  let contracts=0;
  const check=async (cwd:string,test?:string)=>{
    if(!test) return true;
    if(test.startsWith('tests/tool-')) contracts++;
    try {execFileSync(process.execPath,[test],{cwd,stdio:'pipe'});return true;} catch {return false;}
  };
  await assert.rejects(withControl(env,()=>evolveSource(env,metrics,{plan,check,
    project:{brief:'tool',tool:true,finish:()=>assert.fail()}})),/Candidate failed/);
  assert.equal(contracts,2);
  assert.equal(head(),before);
  assert.equal(git(dir,'ls-files','functions/label.ts'),'');
});

test('only matching function executions can trigger rollback, including after a restart', async t => {
  const { env, dir, head } = await fixture(t);
  git(dir, 'restore', '--staged', '--worktree', file);
  const before = activeRevision(env)!;
  await withControl(env, () => evolveSource(env, metrics, {
    plan: async () => edit,
    check: async (cwd, test) => !test || (await fs.readFile(path.join(cwd, file), 'utf8')).includes('a + b'),
  }));
  const after = head();
  git(dir, 'merge', '--ff-only', 'growth/child');
  const impact = new WorkspaceImpact();
  const evaluate = () => withControl(env, () => automaticRollback(env, impact, Date.now() + 5000));
  const requests = (revision: string, failures: number) => Array.from({ length: 20 }, (_, i) => ({
    revision, at: Date.now(), id: String(i), question: 'test',
    ...(i < failures ? { failure: 'provider' as const } : { replyId: 'answer' }),
  }));
  impact.observe(requests(before, 0));
  impact.observe(requests(after, 4));
  assert.equal(await evaluate(), undefined);
  const previous = process.env;
  try {
    process.env = { ...previous, ...env, GROWTH_ENABLED: '1' };
    assert.equal(usedFunction(path.join(dir, file)), digest(file));
  } finally { process.env = previous; }
  const executions = (revision: string, fn: string, failures: number) =>
    requests(revision, 0).map((e, i) => ({ ...e, functions: { [digest(fn)]: i < failures ? 'failed' as const : 'passed' as const } }));
  impact.observe(executions(before, 'other.ts', 0));
  impact.observe(executions(after, 'other.ts', 12));
  assert.equal(await evaluate(), undefined);
  impact.observe(executions(before, file, 0));
  const changed = executions(after, file, 4);
  impact.observe(changed.slice(0, 19));
  assert.equal(await evaluate(), undefined);
  assert.equal(activeRevision(env), after);
  impact.observe(changed.slice(19));
  assert.match((await evaluate())!, /自動変更を復元/);
  assert.equal(git(dir, 'diff', before, head()), '');
});

test('function evidence is scoped to the first eligible request and its active revision', async t => {
  const { env } = await fixture(t);
  let revision = 'before';
  const open = () => new GrowthChannels(env.CONFIG_DIR, '1', async () => null, () => revision);
  const store = open().forChannel('2');
  assert.equal(store.record('3','0','token = private'), undefined);
  assert.equal(store.session('3'), undefined);
  const turn = store.record('3','1','test')!;
  const key = digest(file);
  turn.functionResult(key, false);
  turn.functionResult(key, true);
  turn.functionResult(key, false);
  store.reply('3','1','11','result');
  revision = 'after';
  turn.functionResult(digest('another'), true);
  const next = store.record('3','2','test')!;
  next.functionResult(key, false);
  store.reply('3','2','12','result');
  const { impact } = await open().nightly([]);
  const { old, next: current } = impact.comparison('before','after',key);
  assert.equal(old?.completed, 1);
  assert.equal(old?.success, 0);
  assert.equal(current?.success, 1);
  assert.equal(impact.comparison('before','after',digest('another')).old, undefined);
  store.forget('3');
  next.functionResult(key, true);
  assert.equal((await open().nightly([])).impact.comparison('before','after',key).samples, 0);
});

test('removing the owner objective releases an unfinished plan even without new issues', async t => {
  const { env, head } = await fixture(t);
  const ai = { ...env, GROWTH_SOURCE_ENABLED: '1', GROWTH_CHAT_URL: 'https://model.invalid', GROWTH_MODEL: 'mock' };
  const zero = { requests: 0, failures: 0, down: 0, corrections: 0 };
  const now = Date.now(), prior = head();
  const api = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.doesNotMatch(String(init.body), /removed-objective/);
    return Response.json({ choices: [{ message: { content: 'null' } }] });
  });
  await runWorkspaceCycle({ ...ai, GROWTH_SOURCE_OBJECTIVE: 'removed-objective' }, zero, now);
  assert.equal(api.mock.callCount(), 0);
  assert.match(await runWorkspaceCycle(ai, zero, now + 86_400_000), /自主探索/);
  assert.match(await runWorkspaceCycle(ai, zero, now + 90 * 86_400_000), /自主探索/);
  assert.equal(api.mock.callCount(), 2);
  assert.equal(head(), prior);
  await withControl(ai, async run => assert.ok(!run.get('project')));
});

test('function failure rates count completed calls even without a linked Discord reply', () => {
  const impact = new WorkspaceImpact();
  const key = digest(file);
  for (const revision of ['before', 'after']) {
    impact.observe(Array.from({ length: 25 }, (_, i) => ({
      revision, id: String(i), question: 'test', at: Date.now(),
      replyId: revision === 'after' && i >= 20 ? undefined : String(i + 100),
      functions: { [key]: revision === 'after' && i < 4 ? 'failed' as const : 'passed' as const },
    })));
  }
  const { next } = impact.comparison('before', 'after', key);
  assert.equal(next?.completed, 25);
  assert.equal(next?.success, 21);
  assert.equal(next?.replies, 20);
  assert.equal(impact.regression('before', 'after', 20, .2, key), false, 'four of 25 calls failed');
  impact.observe(['25', '26'].map(id => ({
    revision: 'after', id, question: 'test', at: Date.now(), functions: { [key]: 'failed' as const },
  })));
  assert.equal(impact.regression('before', 'after', 20, .2, key), true, 'six of 27 calls failed');
});

test('a failed function cannot assign corrections or ratings to a successful function or a guide', () => {
  const impact = new WorkspaceImpact();
  const key = digest(file), other = digest('functions/other.ts');
  for (const revision of ['before', 'after']) {
    impact.observe(Array.from({ length: 20 }, (_, i) => {
      const bad = revision === 'after' && i < 4;
      return {
        revision, id: String(i), question: 'test', at: Date.now(), replyId: String(i + 100),
        // A management tool may return an error without raising a provider failure event.
        functions: { [key]: 'passed' as const, [other]: bad ? 'failed' as const : 'passed' as const },
        feedback: bad ? 'down' as const : 'up' as const, correction: bad ? '訂正' : undefined,
      };
    }));
  }
  const { next } = impact.comparison('before', 'after', key);
  assert.equal(next?.success, 20);
  assert.equal(next?.replies, 16);
  assert.equal(next?.corrected, 0);
  assert.equal(next?.down, 0);
  assert.equal(impact.regression('before', 'after', 20, .2, key), false);
  assert.equal(impact.regression('before', 'after', 20, .2), false);
  assert.equal(impact.regression('before', 'after', 20, .2, other), true);
});

test('only attributable replies enter the denominator of the correction rate', () => {
  const impact = new WorkspaceImpact();
  const key = digest(file);
  for (const revision of ['before', 'after']) {
    impact.observe(Array.from({ length: 30 }, (_, i) => ({
      revision, id: String(i), question: 'test', at: Date.now(), functions: { [key]: 'passed' as const },
      replyId: i < 20 ? String(i + 100) : undefined,
      correction: revision === 'after' && i < 4 ? '訂正' : undefined,
    })));
  }
  assert.equal(impact.regression('before', 'after', 20, .2, key), true, 'four of 20 replies were corrected');
  assert.equal(impact.regression('before', 'after', 21, .2, key), false, 'only 20 replies were observed');
});

test('a measured project closes only its own issue, suppresses old evidence and detects recurrence', async t => {
  const { env, dir, head } = await fixture(t);
  git(dir, 'restore', '--staged', '--worktree', file);
  const ai = { ...env, GROWTH_SOURCE_ENABLED: '1', GROWTH_CHAT_URL: 'https://model.invalid', GROWTH_MODEL: 'test', GROWTH_MAX_RETRIES: '0' };
  const before = activeRevision(ai)!;
  const impact = new WorkspaceImpact();
  const zero = { requests: 0, failures: 0, down: 0, corrections: 0 };
  const start = Date.now(), day = 86_400_000;
  const evidence = (revision: string, i: number, at: number, uncertain = false) => ({
    revision, at, id: String(i), replyId: 'r' + i, question: 'private question ' + i,
    answer: uncertain ? '未確認です' : '確認しました',
  });
  impact.observe(Array.from({ length: 5 }, (_, i) => evidence(before, i, start, i < 2)));
  const cycle = (n: number) => runWorkspaceCycle(ai, zero, start + day * n, impact);
  const report = () => withControl(ai, async run => impact.questions.report(undefined, run));
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    const choice = ++calls === 1 ? { approach: 'guide', reference: 0 }
      : calls === 2 ? { file: 'guide.md', find: '', replace: 'Check the source.' } : null;
    return Response.json({ choices: [{ message: { content: JSON.stringify(choice) } }] });
  });
  for (let n = 0; n < 4; n++) await cycle(n);
  assert.match(await report(), /根拠の不足.*2件/);
  git(dir, 'merge', '--ff-only', 'growth/child');
  const after = head();
  await cycle(4);
  impact.observe(Array.from({ length: 4 }, (_, i) => evidence(after, i + 10, start + day * 5)));
  await cycle(10);
  assert.doesNotMatch(await report(), /解決済み/);
  await cycle(11);
  assert.doesNotMatch(await report(), /解決済み/, 'insufficient samples');
  impact.observe([evidence(after, 20, start + day * 12)]);
  await cycle(12);
  assert.match(await report(), /解決済み.*根拠の不足/);
  await cycle(16);
  await withControl(ai, async run => {
    assert.equal(impact.questions.ranked(undefined, run).length, 0);
    assert.doesNotMatch(run.get('resolvedQuestions')! + run.get('explorations')!, /private|未確認です/);
    assert.equal(JSON.parse(run.get('project')!).stage, 'done');
  });
  impact.observe([evidence(after, 30, start + day * 17, true)]);
  assert.match(await report(), /再発.*根拠の不足.*1件/);
  assert.doesNotMatch(await report(), /解決済み/);
  impact.observe([evidence(after, 31, start + day * 18, true)]);
  await cycle(18);
  await withControl(ai, async run => assert.equal(JSON.parse(run.get('project')!).stage, 'research'));
  await withControl(ai, () => evolveSource(ai, zero, { revert: true }));
  assert.match(await report(), /再発/, 'proposing a reversal alone does not change live behavior');
  git(dir, 'merge', '--ff-only', 'growth/child');
  await withControl(ai, () => automaticRollback(ai, impact, start + day * 19));
  assert.doesNotMatch(await report(), /再発|解決済み/);
  assert.match(await report(), /根拠の不足.*4件/);
});
