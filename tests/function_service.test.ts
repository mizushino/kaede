import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { link, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { FunctionService } from '../src/core/function_service.js';
import { FunctionLoader } from '../src/core/functions.js';
import { MAX_FUNCTION_BYTES, runIsolatedFunction } from '../src/security/function_runner.js';

const linux = { skip: process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch) };
const source = `
  import { z } from 'zod';
  export const name = 'text';
  export const description = 'Trim spaces';
  export function createTools(ctx: unknown) {
    return [{
      name: 'trim_text',
      description,
      parameters: z.object({ input: z.string() }),
      handler: async ({input}: {input: string}) => ({ result: input.trim(), pid: process.pid, context: Object.keys(ctx) }),
    }];
  }
`;

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'kaede-functions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const functions = new FunctionService(path.join(dir, 'workspace', 'functions'));
  const filename = 'text.ts';
  const file = await functions.write(filename, source);
  return { dir, functions, filename, file };
}

test('function discovery leaves an empty workspace untouched until the first write', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'kaede-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'functions');
  const functions = new FunctionService(dir);
  assert.deepEqual(await new FunctionLoader(dir).loadTools({}), []);
  assert.deepEqual(await functions.list(), []);
  assert.equal(await functions.resolve('text'), null);
  assert.deepEqual(await readdir(root), []);
  await functions.write('text.ts', source);
  assert.equal(await functions.resolve('text'), 'text.ts');
});

test('function adapters use the same source, metadata, file checks, and feature switch', async t => {
  const { dir, functions, filename, file } = await fixture(t);
  const outside = path.join(dir, 'policy.ts');
  await writeFile(outside, 'private');
  await symlink(outside, path.join(functions.functionsDir, 'link.ts'));
  await link(outside, path.join(functions.functionsDir, 'hard.ts'));
  assert.deepEqual(await functions.invoke('list_funcs', {}), {
    functions: [{ file: filename, name: 'text', description: 'Trim spaces' }],
  });
  assert.equal(await functions.resolve('text'), filename);
  assert.equal(await functions.resolve('link'), null);
  for (const unsafe of ['../policy.ts', '..\\policy.ts', 'link.ts', 'hard.ts', 'token.json', file]) {
    await assert.rejects(functions.read(unsafe));
    await assert.rejects(functions.write(unsafe, 'change'));
    await assert.rejects(functions.delete(unsafe));
    await assert.rejects(functions.run(unsafe, 'trim_text'));
  }
  assert.equal(await readFile(outside, 'utf8'), 'private');
  await assert.rejects(functions.write(filename, 'x'.repeat(MAX_FUNCTION_BYTES + 1)));
  assert.deepEqual(await functions.invoke('read_func', { filename }), { content: source });
  assert.deepEqual(await functions.invoke('delete_func', { filename }), { success: true });
  assert.deepEqual(await functions.invoke('write_func', { filename, content: source }), { success: true, path: file });
  const enabled = process.env.ENABLE_FUNCTION_TOOLS;
  t.after(() => {
    if (enabled === undefined) delete process.env.ENABLE_FUNCTION_TOOLS;
    else process.env.ENABLE_FUNCTION_TOOLS = enabled;
  });
  process.env.ENABLE_FUNCTION_TOOLS = '0';
  const loader = new FunctionLoader(functions.functionsDir);
  assert.deepEqual(await loader.loadTools({}), []);
  assert.deepEqual(loader.createTools({}), []);
  await assert.rejects(functions.invoke('run_func', { filename, tool: 'trim_text' }), /disabled/);
});

test('Copilot discovery and both invocation paths use fresh workers with no host context', linux, async t => {
  const { functions, filename } = await fixture(t);
  const loader = new FunctionLoader(functions.functionsDir);
  const [tool] = await loader.loadTools({ secret: 'bot credential' });
  assert.equal(tool.name, 'trim_text');
  assert.equal((tool.parameters as { type: string }).type, 'object');
  const args = { input: '  hello  ' };
  const fromCopilot = await tool.handler!(args, {} as never) as { result: string; pid: number; context: string[] };
  assert.equal(fromCopilot.result, 'hello');
  assert.notEqual(fromCopilot.pid, process.pid);
  assert.deepEqual(fromCopilot.context, []);
  const fromMcp = await functions.invoke('run_func', { filename, tool: tool.name, args }) as typeof fromCopilot;
  assert.equal(fromMcp.result, 'hello');
  assert.notEqual(fromMcp.pid, process.pid);
  assert.notEqual(fromMcp.pid, fromCopilot.pid);
  await functions.write('add.mjs', `
    export function createTools() {
      return [{name:'add', description:'Add', parameters:{type:'object'}, handler: ({a,b}) => a + b}];
    }`);
  assert.equal((await functions.describe('add.mjs'))[0].name, 'add');
  const run = loader.createTools({}).find(tool => tool.name === 'run_func')!;
  assert.equal(await run.handler!({ filename: 'add.mjs', tool: 'add', args: { a: 5, b: 8 } }, {} as never), 13);
});

test('worker is restricted even inside the bot Landlock policy, including during discovery', linux, async t => {
  const { dir, functions } = await fixture(t);
  const config = path.join(dir, 'state');
  const workspace = path.join(dir, 'workspace');
  const other = path.join(dir, 'other');
  await writeFile(other, 'other bot');
  const targets = [other, path.join(config, 'private'), path.join(workspace, 'private')];
  await functions.write('check.js', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { execFileSync } from 'node:child_process';
    function verify() {
      for (const key of ['DISCORD_BOT_TOKEN', 'CONFIG_DIR', 'GROWTH_API_KEY', 'HOME', 'OTHER_BOT_TOKEN']) {
        assert.equal(process.env[key], undefined);
      }
      for (const file of ${JSON.stringify(targets)}) {
        assert.throws(() => fs.readFileSync(file), {code: 'ERR_ACCESS_DENIED'});
        assert.throws(() => fs.writeFileSync(file, 'modified'), {code: 'ERR_ACCESS_DENIED'});
      }
      assert.throws(() => execFileSync('/usr/bin/true'), {code: 'ERR_ACCESS_DENIED'});
    }
    verify();
    export function createTools() {
      return [{ name: 'check', description: 'Check', parameters: {type: 'object'}, handler: () => { verify(); return 'ok' } }];
    }
  `);
  const entry = path.join(dir, 'runtime.ts');
  await writeFile(entry, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { FunctionService } from '${path.resolve('src/core/function_service.ts')}';
    assert.equal(process.env.DISCORD_BOT_TOKEN, 'test');
    fs.writeFileSync(process.env.CONFIG_DIR + '/private', 'state');
    fs.writeFileSync(process.env.WORKSPACE_DIR + '/private', 'workspace');
    const functions = new FunctionService(process.env.WORKSPACE_DIR + '/functions');
    void (async () => {
      assert.equal((await functions.describe('check.js'))[0].name, 'check');
      assert.equal(await functions.run('check.js', 'check'), 'ok');
    })();
  `);
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    "import { launchRestricted } from './src/core/isolation.ts'; launchRestricted(process.env.TEST_ENTRY);"], {
    env: { PATH: process.env.PATH, HOME: dir, DISCORD_BOT_TOKEN: 'test', GROWTH_API_KEY: 'secret',
      OTHER_BOT_TOKEN: 'other', CONFIG_DIR: config, TEMPORARY_DIR: path.join(dir, 'tmp'), WORKSPACE_DIR: workspace,
      AGENT: 'function-test-' + process.pid, TEST_ENTRY: entry },
    timeout: 20_000,
  });
  assert.deepEqual(await Promise.all(targets.map(file => readFile(file, 'utf8'))), ['other bot', 'state', 'workspace']);
});

test('workers have bounded lifetime and output, and exceptions do not forward function source or arguments', linux, async () => {
  await assert.rejects(runIsolatedFunction({ source: 'while (true) {}', typescript: false }, 500), /exceeded limit/);
  await assert.rejects(runIsolatedFunction({
    source: 'process.stdout.write("x".repeat(400000))', typescript: false,
  }));
  await assert.rejects(runIsolatedFunction({
    source: 'throw new Error("private details")', typescript: false,
  }), { message: 'Isolated function failed' });
});

test('function results are scoped to a recorded turn and never contain arguments or file names', linux, async t => {
  const { functions, filename } = await fixture(t);
  const config = await mkdtemp(path.join(tmpdir(), 'kaede-outcomes-'));
  const previous = process.env;
  process.env = { ...previous, GROWTH_ENABLED: '1', CONFIG_DIR: config, WORKSPACE_DIR: functions.functionsDir };
  t.after(async () => { process.env = previous; await rm(config, { recursive: true, force: true }); });
  const calls: unknown[][] = [];
  const result = (...values: [string, boolean]) => { calls.push(values); };
  const request = { functionResult: result } as import('../src/core/queue_state.js').ActiveRequest;
  const loader = new FunctionLoader(functions.functionsDir, () => request);
  const [tool] = await loader.loadTools({});
  await tool.handler!({ input: 'private-invocation' }, {} as never);
  await assert.rejects(functions.invoke('run_func', { filename, tool: 'missing' }, request));
  assert.match(String(calls[0][0]), /^[a-f0-9]{64}$/);
  assert.deepEqual(calls, [[calls[0][0], false], [calls[0][0], true]]);
});
