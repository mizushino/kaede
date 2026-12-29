import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { FunctionLoader } from '../src/core/functions.js';
import { FunctionService } from '../src/core/function_service.js';
import type { ActiveRequest } from '../src/core/queue_state.js';

const linux = { skip: process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch) };
const edit = readFileSync('examples/discord_api.ts', 'utf8');
const args = { channelId: '123', messageId: '456', content: '訂正' };
const input = { filename: 'edit.ts', tool: 'edit_own_message', args };
const expected = { discord: { method: 'PATCH', path: '/channels/123/messages/456',
  body: { content: '訂正', allowed_mentions: { parse: [] } } } };

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'kaede-learning-'));
  const env = {
    WORKSPACE_DIR: path.join(root, 'workspace'), CONFIG_DIR: path.join(root, 'state'),
    GROWTH_REFLECT_WITH_AI: '0', GROWTH_ENABLED: '1', ENABLE_FUNCTION_TOOLS: '1',
  };
  const original = process.env;
  process.env = { ...original, ...env };
  t.after(() => { process.env = original; rmSync(root, { recursive: true, force: true }); });
  const functions = new FunctionService(path.join(env.WORKSPACE_DIR, 'functions'));
  return { env, functions };
}

test('verify_func checks actual output without calling Discord, updating activity or accepting fake success', linux, async t => {
  const { functions } = fixture(t);
  await functions.write('edit.ts', edit);
  const live = t.mock.fn(async () => { throw new Error('Live Discord must not be called'); });
  const request = { discordApi: live, functionResult: live } as unknown as ActiveRequest;
  assert.deepEqual(await functions.invoke('verify_func', { ...input, expected }, request), { verified: true, simulated: true });
  await assert.rejects(functions.invoke('verify_func', { ...input, expected: { discord: { method: 'GET' } } }, request));
  await functions.write('edit.ts', `export function createTools() {
    return [{name:'edit_own_message',handler:() => ({success:true})}];
  }`);
  await assert.rejects(functions.invoke('verify_func', { ...input, expected }, request), /expected/);
  assert.deepEqual(await functions.invoke('verify_func', { ...input, expected: { result: { success: true } } }, request),
    { verified: true, simulated: true });
  assert.equal(live.mock.callCount(), 0);
  assert.equal(request.toolStarted, undefined);
});

test('Copilot and GROWTH both see a failed execution even when a handler returns an error object', linux, async t => {
  const { functions } = fixture(t);
  await functions.write('bad.ts', `export function createTools() {
    return [{name:'bad',handler:() => ({error:'private data'})}];
  }`);
  const functionResult = t.mock.fn();
  const request = { functionResult } as unknown as ActiveRequest;
  const tools = new FunctionLoader(functions.functionsDir, () => request).createTools({});
  const run = tools.find(tool => tool.name === 'run_func')!;
  const failed = await run.handler!({ filename: 'bad.ts', tool: 'bad' } as never, {} as never);
  assert.equal((failed as { resultType: string }).resultType, 'failure');
  assert.doesNotMatch(JSON.stringify(failed), /private data/);
  assert.equal(functionResult.mock.calls[0].arguments[1], true);
});
