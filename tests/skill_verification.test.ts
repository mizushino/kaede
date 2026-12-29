import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { FunctionLoader } from '../src/core/functions.js';
import { FunctionService } from '../src/core/function_service.js';
import type { ActiveRequest } from '../src/core/queue_state.js';
import { checkDiscordSkills } from '../src/growth/discord_skills.js';
import { validateGrowthMaterials } from '../src/growth/materials.js';
import { createPlanner } from '../src/growth/planner.js';
import { GrowthStore } from '../src/growth/store.js';
import { digest } from '../src/growth/strategy.js';

const linux = { skip: process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch) };
const edit = readFileSync('examples/discord_api.ts', 'utf8');
const reaction = readFileSync('examples/reaction.ts', 'utf8');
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
  const dir = path.join(env.WORKSPACE_DIR, 'growth');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'keywords.json'), JSON.stringify({ reaction: ['リアクション'], edit: ['編集'], lurk: ['閲覧のみ'] }));
  writeFileSync(path.join(dir, 'procedures.json'), JSON.stringify({ edit: '自分の投稿の本文を訂正する' }));
  const functions = new FunctionService(path.join(env.WORKSPACE_DIR, 'functions'));
  return { env, functions };
}

test('independent fixtures catch broken Discord skills before replacement and before learning', linux, async t => {
  const { env, functions } = fixture(t);
  validateGrowthMaterials(env);
  await functions.write('reaction.ts', reaction);
  await functions.write('edit.ts', edit);
  assert.deepEqual(await checkDiscordSkills(env), ['reaction', 'edit']);
  const broken = edit.replace("method: 'PATCH'", "method: 'DELETE'");
  await assert.rejects(functions.invoke('write_func', { filename: 'edit.ts', content: broken }), /expected/);
  assert.equal(await functions.read('edit.ts'), edit);
  const store = new GrowthStore(env.CONFIG_DIR, '10', '20', createPlanner(env));
  // Direct workspace edits bypass write_func. Reflection must recheck the file.
  await functions.write('edit.ts', broken);
  store.record('30', '40', 'メッセージの編集を覚えて');
  assert.match(await store.reflect('30'), /edit の検証に失敗/);
  assert.equal(store.record('30', '41', '編集して')?.hints.length, 0);
  await functions.write('edit.ts', edit);
  assert.match(await store.reflect('30'), /習得 1/);
  assert.deepEqual(store.record('30', '42', '本文を編集して')?.hints[0]?.steps, ['自分の投稿の本文を訂正する']);
  await functions.write('reaction.ts', reaction.replace("discord: 'remove_reaction'", "discord: 'add_reaction'"));
  await assert.rejects(checkDiscordSkills(env), /reaction の検証に失敗/);
});

test('failed live edits cannot become successful training examples even when the simulation passes', linux, async t => {
  const { functions, env } = fixture(t);
  await functions.write('edit.ts', edit);
  const store = new GrowthStore(env.CONFIG_DIR, '10', '20', createPlanner(env), () => 'revision');
  const key = digest('functions/edit.ts');
  const attempt = store.record('30', '40', 'メッセージの編集を覚えて')!;
  attempt.functionResult(key, true);
  assert.match(await store.reflect('30'), /成功例として採用しません/);
  assert.match(store.status('30'), /習得 0/);
  const other = store.record('50', '60', '本文の編集を覚えて')!;
  other.functionResult(key, false);
  assert.match(await store.reflect('50'), /習得 1/);
  other.functionResult(key, true);
  assert.match(store.status('50'), /習得 0/);
});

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
