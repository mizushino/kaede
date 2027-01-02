import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Bot } from '../src/core/bot.js';
import {
  assertAvailableWorkspace, listBots, loadBotEnvironment, maxProviderAttempts, resolveBotEnv,
  runtimeConfig, userResponseTimeout, validatePolicy, voiceSilenceMs,
} from '../src/core/config.js';
import { localVoiceModel } from '../src/core/voice_model.js';
import { loadPermissionConfig } from '../src/core/permissions.js';

test('local speech accepts only the packaged models and defaults to PDD2', () => {
  assert.equal(localVoiceModel(validatePolicy({})).id, 'pdd2');
  for (const id of ['pdd2', 'pdd4']) {
    assert.equal(localVoiceModel(validatePolicy({ VOICE_LOCAL_MODEL: id })).id, id);
  }
  for (const value of ['', 'other', '../pdd4', 'constructor']) {
    assert.throws(() => validatePolicy({ VOICE_LOCAL_MODEL: value }), /VOICE_LOCAL_MODEL/);
  }
});

test('only named bots use their own policy, credentials and paths', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.env.defaults'), 'SESSION_SCOPE=channel\nAGENT_MODEL=base');
  fs.writeFileSync(path.join(root, '.env'), 'AGENT_NAME=uno\nAGENT_MODEL=regular');
  fs.writeFileSync(path.join(root, '.env.uno'), 'AGENT_MODEL=named');
  assert.deepEqual(listBots(root), []);
  assert.throws(() => resolveBotEnv('', {}, root));
  assert.throws(() => resolveBotEnv('uno', {}, root));
  const state = path.join(root, '.kaede', 'uno');
  fs.mkdirSync(state, {recursive:true});
  fs.writeFileSync(path.join(state, 'policy.json'), '{"AGENT_PROVIDER":"codex"}');
  fs.writeFileSync(path.join(state, '.env'), 'DISCORD_BOT_TOKEN=test-only');
  const env = resolveBotEnv('uno', {GITHUB_TOKEN:'other',AGENT_MODEL:'other'},root);
  assert.deepEqual(listBots(root), ['uno']);
  assert.throws(() => assertAvailableWorkspace('workspace/uno', 'dos', root), /overlap/);
  assert.equal(env.SESSION_SCOPE, undefined);
  assert.equal(env.AGENT_NAME, 'uno');
  assert.equal(env.AGENT_MODEL, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.DISCORD_BOT_TOKEN, 'test-only');
  assert.equal(runtimeConfig(env).workspace,path.join(root,'workspace','uno'));
  assert.throws(() => resolveBotEnv('../uno', {}, root));
  assert.throws(() => runtimeConfig({AGENT_NAME:'../peer'}));
  assert.throws(() => validatePolicy({GROWTH_MAX_EXPERIMENTS:'-5'}));
  assert.throws(() => validatePolicy({GROWTH_MAX_EXPERIMENTS:5}));
  assert.throws(() => validatePolicy({GROWTH_MAX_RUNTIME_MINUTES:'1441'}));
  assert.throws(() => validatePolicy({GROWTH_MAX_COMMITS_PER_DAY:'0.5'}));
  assert.throws(() => validatePolicy({GROWTH_EVALUATION:'other'}));
  assert.throws(() => runtimeConfig({CONFIG_DIR: 'workspace/settings'}));
  assert.throws(() => validatePolicy({WORKSPACE_DIR: 'somewhere'}));
  assert.throws(() => validatePolicy({GITHUB_TOKEN: 'test'}));
  assert.throws(() => validatePolicy({RESPONSE_MODE:'surprise'}));
  fs.writeFileSync(path.join(state, '.env'), 'WORKSPACE_DIR=./other');
  assert.throws(() => resolveBotEnv('uno',{},root));
});

test('conversation scope defaults to server and respects explicit policies', () => {
  assert.equal(runtimeConfig({}).scope, 'server');
  assert.equal(runtimeConfig({ SESSION_SCOPE: '' }).scope, 'server');
  for (const scope of ['server', 'channel', 'global']) {
    const policy = validatePolicy({ SESSION_SCOPE: scope, GROWTH_ENABLED: '1' });
    assert.equal(runtimeConfig(policy).scope, scope);
  }
  assert.throws(() => validatePolicy({ SESSION_SCOPE: 'other' }));
  assert.throws(() => runtimeConfig({ SESSION_SCOPE: 'other' }));
});

test('unsupported settings cannot be silently dropped', () => {
  assert.throws(() => validatePolicy({ GROWTH_MAX_AI_CALLS: '20' }), /Unsupported policy key/);
  assert.equal(validatePolicy({ COPILOT_TURN_TIMEOUT_MS: '900000' }).COPILOT_TURN_TIMEOUT_MS, '900000');
  for (const value of ['0', '-1', '1.5', '2147483648', 'bad', '']) {
    assert.throws(() => validatePolicy({ COPILOT_TURN_TIMEOUT_MS: value }), /COPILOT_TURN_TIMEOUT_MS/);
  }
});

test('provider attempts and response timers reject values that skip sends or overflow Node timers', () => {
  for (const [key, parse, initial, max] of [
    ['MAX_RETRIES', maxProviderAttempts, 5, 1_073_742],
    ['USER_RESPONSE_TIMEOUT_MS', userResponseTimeout, 300_000, 2_147_483_647],
  ] as const) {
    assert.equal(parse({}), initial);
    for (const n of [1, initial, max]) assert.equal(parse(validatePolicy({ [key]: String(n) })), n);
    for (const value of ['', '0', '-1', '1.5', '2e2', 'NaN', 'Infinity', ' 2', String(max + 1), '2147483648']) {
      const env = { [key]: value };
      assert.throws(() => validatePolicy(env), new RegExp(key));
      assert.throws(() => parse(env), new RegExp(key));
    }
  }
});

test('permission requests read the current bot response timeout', t => {
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = {};
  assert.equal(loadPermissionConfig().approvalTimeoutMs, 300_000);
  process.env.USER_RESPONSE_TIMEOUT_MS = '1200';
  assert.equal(loadPermissionConfig().approvalTimeoutMs, 1200);
  process.env.USER_RESPONSE_TIMEOUT_MS = '2147483648';
  assert.throws(() => loadPermissionConfig(), /USER_RESPONSE_TIMEOUT_MS/);
});

test('Codex voice prefill is opt-in per bot', () => {
  assert.equal(validatePolicy({}).CODEX_VOICE_PREFILL, undefined);
  for (const value of ['0', '1']) assert.equal(validatePolicy({ CODEX_VOICE_PREFILL: value }).CODEX_VOICE_PREFILL, value);
  assert.throws(() => validatePolicy({ CODEX_VOICE_PREFILL: 'true' }));
});

test('voice silence defaults to 300 ms and accepts whole milliseconds in the supported range', () => {
  assert.equal(voiceSilenceMs(validatePolicy({})), 300);
  for (const ms of [100, 300, 400, 5000]) {
    assert.equal(voiceSilenceMs(validatePolicy({ VOICE_SILENCE_MS: String(ms) })), ms);
  }
  for (const value of ['', '0', '-1', '99', '5001', '300.5', '300ms', '3e2']) {
    assert.throws(() => validatePolicy({ VOICE_SILENCE_MS: value }), /VOICE_SILENCE_MS/);
  }
});

test('voice API uses a dedicated origin and never stores credentials in policy', () => {
  const policy = (url: string) => validatePolicy({ VOICE_API_BASE_URL: url });
  assert.equal(policy('http://192.168.1.2:8001/v1/').VOICE_API_BASE_URL, 'http://192.168.1.2:8001/v1');
  assert.equal(policy('https://voice.example/v1').VOICE_API_BASE_URL, 'https://voice.example/v1');
  for (const value of ['file:///v1', 'https://key@host/v1', 'http://host/v1?key=1',
    'https://host/path/v1', 'https://host/v1#x', 'http://host:99999/v1', 'http://host', '']) {
    assert.throws(() => policy(value), /VOICE_API_BASE_URL/);
  }
  assert.throws(() => validatePolicy({ VOICE_API_KEY: 'dummy' }), /Unsupported policy key/);
  assert.throws(() => validatePolicy({ VOICE_API_VOICE: 'unsupported' }));
});

test('startup refuses missing settings and interrupted writes without affecting other bots', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'config-'));
  const env = process.env;
  t.after(() => {
    process.env = env;
    fs.rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(process, 'cwd', () => root);
  fs.writeFileSync(path.join(root, '.env.uno'), 'AGENT_NAME=uno\nWORKSPACE_DIR=./legacy\nDISCORD_BOT_TOKEN=legacy');
  process.env = { AGENT: 'uno' };
  assert.throws(loadBotEnvironment, /doctor/);
  assert.equal(process.env.DISCORD_BOT_TOKEN, undefined);
  assert.deepEqual(fs.readdirSync(root), ['.env.uno']);

  const stage = fs.mkdtempSync(path.join(root, 'workspace-staging-uno.'));
  fs.writeFileSync(path.join(stage, 'moves.jsonl'), '');
  const one = path.join(root,'.kaede','uno');
  fs.mkdirSync(one, { recursive: true });
  fs.writeFileSync(path.join(one,'policy.json'), '{}');
  fs.writeFileSync(path.join(one,'.env'), 'DISCORD_BOT_TOKEN=test');
  assert.throws(loadBotEnvironment, /doctor/);
  assert.deepEqual(process.env, { AGENT: 'uno' });
  const state = path.join(root, '.kaede', 'dos');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'policy.json'), '{}', { mode: 0o400 });
  fs.writeFileSync(path.join(state, '.env'), 'DISCORD_BOT_TOKEN=other', { mode: 0o400 });
  process.env = { AGENT: 'dos' };
  loadBotEnvironment();
  assert.equal(process.env.DISCORD_BOT_TOKEN, 'other');
  assert.deepEqual(fs.readdirSync(path.dirname(state)).sort(), ['dos','uno']);
});

test('a completed replacement between opening policy and credentials cannot mix revisions', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(root, '.kaede', 'uno');
  fs.mkdirSync(state, { recursive: true });
  const policy = path.join(state, 'policy.json'), secrets = path.join(state, '.env');
  fs.writeFileSync(policy, '{"GROWTH_CHAT_URL":"https://old.invalid"}');
  fs.writeFileSync(secrets, 'GROWTH_API_KEY=old');
  fs.writeFileSync(policy + '.new', '{"GROWTH_CHAT_URL":"https://new.invalid"}');
  fs.writeFileSync(secrets + '.new', 'GROWTH_API_KEY=new');
  const open = fs.openSync;
  const hook = t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (args[0] === secrets) {
      fs.renameSync(secrets + '.new', secrets);
      fs.renameSync(policy + '.new', policy);
    }
    return open(...args);
  });
  assert.throws(() => resolveBotEnv('uno', {}, root), /changed during startup/);
  hook.mock.restore();
  assert.equal(resolveBotEnv('uno', {}, root).GROWTH_API_KEY, 'new');
});

test('duplicate events are ignored and recent IDs survive trimming', () => {
  const ctx = Object.assign(Object.create(Bot.prototype), {processedMessages:new Set()});
  assert.equal(ctx.isDuplicate('a'),false);
  assert.equal(ctx.isDuplicate('a'),true);
  for(let i=0;i<1000;i++) ctx.isDuplicate(String(i));
  assert.equal(ctx.isDuplicate('999'),true);
  assert.equal(ctx.isDuplicate('a'),false);
});

test('all growth limits share defaults, zero handling and numeric bounds with policy validation', async () => {
  const { growthLimit, growthLimitKeys, growthLimits, validGrowthLimit } = await import('../src/core/growth_settings.js');
  for (const key of growthLimitKeys) {
    const { initial, max } = growthLimits[key];
    assert.equal(growthLimit({}, key), initial);
    assert.equal(growthLimit(validatePolicy({ [key]: '' }), key), initial);
    for (const value of ['0', String(initial), String(max)]) {
      assert.ok(validGrowthLimit(key, value));
      assert.equal(growthLimit(validatePolicy({ [key]: value }), key), Number(value));
    }
    for (const value of ['-1', '1.2', '1e0', String(max + 1)]) {
      assert.ok(!validGrowthLimit(key, value));
      assert.throws(() => validatePolicy({ [key]: value }), new RegExp(key));
      assert.throws(() => growthLimit({ [key]: value }, key), new RegExp(key));
    }
  }
});
