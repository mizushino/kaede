import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseEnv } from 'node:util';
import { Bot } from '../src/core/bot.js';
import { assertAvailableWorkspace, isSecretKey, listBots, resolveBotEnv, runtimeConfig, validatePolicy } from '../src/core/config.js';

test('legacy selection is independent of AGENT_NAME; managed names own policy, credentials and paths', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.env.defaults'), 'SESSION_SCOPE=channel\nAGENT_MODEL=base');
  fs.writeFileSync(path.join(root, '.env'), 'AGENT_NAME=uno\nAGENT_MODEL=regular');
  fs.writeFileSync(path.join(root, '.env.uno'), 'AGENT_MODEL=named');
  const regular = resolveBotEnv('', {}, root);
  assert.equal(regular.AGENT, '');
  assert.equal(regular.AGENT_MODEL, 'regular');
  assert.equal(regular.SESSION_SCOPE, 'channel');
  assert.equal(resolveBotEnv('uno', {}, root).AGENT_MODEL, 'named');
  assert.throws(() => assertAvailableWorkspace('workspace/dos', 'uno', root), /overlap/);
  const state = path.join(root, '.kaede', 'uno');
  fs.mkdirSync(state, {recursive:true});
  fs.writeFileSync(path.join(state, 'policy.json'), '{"AGENT_PROVIDER":"codex"}');
  fs.writeFileSync(path.join(state, '.env'), 'DISCORD_BOT_TOKEN=test-only');
  const env = resolveBotEnv('uno', {GITHUB_TOKEN:'other',AGENT_MODEL:'other'},root);
  assert.deepEqual(listBots(root), ['', 'uno']);
  assert.equal(env.AGENT_NAME, 'uno');
  assert.equal(env.AGENT_MODEL, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.DISCORD_BOT_TOKEN, 'test-only');
  assert.equal(runtimeConfig(env).workspace,path.join(root,'workspace','uno'));
  assert.throws(() => resolveBotEnv('../uno', {}, root));
  assert.throws(() => runtimeConfig({AGENT_NAME:'../peer'}));
  assert.throws(() => validatePolicy({GROWTH_MAX_AI_CALLS:'-5'}));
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

test('all non-path sample settings have an explicit destination', () => {
  for (const file of fs.readdirSync('examples').filter(name => name.startsWith('.env.example.'))) {
    const sample = parseEnv(fs.readFileSync(path.join('examples',file),'utf8'));
    for (const key of Object.keys(sample)) {
      if (isSecretKey(key) || ['WORKSPACE_DIR','TEMPORARY_DIR','AGENT_NAME','AGENTS_MD_PATH','PROMPTS_DIR','FUNCTIONS_DIR'].includes(key)) delete sample[key];
    }
    assert.deepEqual(validatePolicy(sample), {...sample});
  }
});

test('duplicate events are ignored and recent IDs survive trimming', () => {
  const ctx = Object.assign(Object.create(Bot.prototype), {processedMessages:new Set()});
  assert.equal(ctx.isDuplicate('a'),false);
  assert.equal(ctx.isDuplicate('a'),true);
  for(let i=0;i<1000;i++) ctx.isDuplicate(String(i));
  assert.equal(ctx.isDuplicate('999'),true);
  assert.equal(ctx.isDuplicate('a'),false);
});
