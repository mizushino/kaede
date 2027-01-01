import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { FunctionLoader } from '../src/core/functions.js';
import { FunctionService } from '../src/core/function_service.js';
import type { ActiveRequest } from '../src/core/queue_state.js';
import { checkDiscordSkills } from '../src/growth/discord_skills.js';
import { validateGrowthMaterials } from '../src/growth/materials.js';
import { createPlanner } from '../src/growth/planner.js';
import { GrowthChannels, GrowthStore } from '../src/growth/store.js';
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

test('a late live failure withdraws even an archived procedure from the profile and its recovery copy', async t => {
  const { env } = fixture(t);
  const open = () => new GrowthStore(env.CONFIG_DIR, '10', '20', async events => ({
    source: events.at(-1)!.id, goal: '編集', lesson: '自分の本文を更新する', triggers: ['編集'], steps: ['edit'],
  }), () => 'revision');
  const store = open();
  const request = store.record('30', '40', '本文を編集して')!;
  const key = digest('functions/edit.mjs');
  request.functionResult(key, false);
  await store.reflect('30');
  assert.match(store.memory('30', 'archive', '40'), /更新/);
  request.functionResult(digest('functions/reaction.ts'), true);
  assert.match(store.memory('30'), /保管中/);
  request.functionResult(key, true);
  const file = path.join(env.CONFIG_DIR, 'memory/10/20/30.json');
  assert.equal(existsSync(file + '.memory'), false);
  request.functionResult(key, false);

  const restarted = open();
  assert.doesNotMatch(restarted.memory('30', 'restore', '40'), /更新/);
  assert.deepEqual(restarted.record('30', '41', '本文を編集して')!.hints, []);
  const source = JSON.parse(readFileSync(file, 'utf8')).events[0];
  assert.equal(source.functions[key], 'failed');
  assert.equal(source.reviewed, false);
});

test('legacy profiles with failed Discord evidence cannot restore or share the affected procedure', async t => {
  const { env } = fixture(t);
  const open = () => new GrowthChannels(env.CONFIG_DIR, '10', async () => ({
    source: '40', goal: 'リアクション', lesson: '絵文字を選ぶ', triggers: ['リアクション'], steps: ['reaction'],
  }));
  const original = open().forChannel('20');
  original.record('30', '40', 'リアクションして');
  await original.reflect('30');
  original.record('30', '50', '今後は献立を箇条書きで');
  const file = path.join(env.CONFIG_DIR, 'memory/10/20/30.json');
  const profile = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(profile.skills.length, 2);
  profile.events[0].functions = { [digest('functions/reaction.js')]: 'failed' };
  for (const archived of [false, true]) {
    if (archived) profile.archive = profile.skills.splice(0, 1);
    writeFileSync(file, JSON.stringify(profile));
    const restarted = open();
    const store = restarted.forChannel('20');
    const mirror = JSON.parse(readFileSync(file + '.memory', 'utf8'));
    assert.deepEqual(mirror.skills.map((s: { source: string }) => s.source), ['50']);
    assert.equal(mirror.archive?.length ?? 0, 0);
    if (archived) assert.doesNotMatch(store.memory('30', 'restore', '40'), /更新/);
    assert.deepEqual(restarted.forChannel('99').record('5', archived ? '1' : '2', 'リアクション')!.hints, []);
    assert.deepEqual(store.record('30', '41', 'リアクション')!.hints, []);
    writeFileSync(file, '{');
    assert.match(store.recover('30'), /復旧/);
    assert.equal(store.record('30', '42', '献立')!.hints.length, 1);
    assert.deepEqual(store.record('30', '43', 'リアクション')!.hints, []);
  }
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
