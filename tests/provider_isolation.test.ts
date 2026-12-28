import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { providerLaunch } from '../src/security/provider.js';
import { discordMcp } from '../src/mcp/bridge.js';
import { askModel } from '../src/core/growth/model.js';

// Run the probe inside the first Landlock policy, using only synthetic data.
async function probe() {
  const testCli = process.env.ACP_COMMAND!;
  const peer = path.resolve('tests/fixtures/growth-cli.mjs');
  const mcp = discordMcp('synthetic');
  const workspace = process.env.WORKSPACE_DIR!;
  const config = process.env.CONFIG_DIR!;
  const growth = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-growth-'));
  const secrets = ['.env', 'policy.json', 'growth-control/local.sqlite', 'home/.config/gh/hosts.yml'];
  for (const name of secrets) {
    const file = path.join(config, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'private');
  }
  fs.writeFileSync(path.join(workspace, 'chat'), 'normal');
  for (const name of ['copilot', 'claude', 'codex', 'acp', 'antigravity'] as const) {
    process.env.AGENT_PROVIDER = name;
    const env = { ...process.env, CODEX_API_KEY: 'test-codex', ANTHROPIC_API_KEY: 'test-claude',
      CODEX_BASE_URL: 'https://codex.invalid', CODEX_PATH: peer, CLAUDE_COMMAND: peer,
      ANTIGRAVITY_COMMAND: peer, ACP_COMMAND: peer, AGENT_MODEL: 'chat-model',
      GROWTH_MODEL: name === 'codex' ? 'growth-model' : '' };
    const launch = providerLaunch(name, testCli, env)!;
    const args = JSON.stringify({ config, workspace, secrets, mcp: name === 'acp' ? mcp : undefined });
    const check = (launch: NonNullable<ReturnType<typeof providerLaunch>>, mode: string) => {
      const stdout = execFileSync(launch.command, [args, mode], {
        env: { ...process.env, ...launch.env }, encoding: 'utf8', timeout: 15000,
      });
      assert.equal(stdout.trim(), 'ok');
    };
    check(launch, 'chat');
    check(providerLaunch(name, testCli, env, growth)!, 'growth');
    if (name !== 'copilot') assert.deepEqual(await askModel(env, 'test', {}), { ok: true });
  }
  for (const name of secrets) assert.equal(fs.readFileSync(path.join(config, name), 'utf8'), 'private');
  process.env.TEMPORARY_DIR = path.join(config, 'growth-control');
  assert.throws(() => providerLaunch('acp', testCli, process.env), /private bot state/);
}

if (process.argv[2] === 'provider-runtime') {
  await probe();
} else {
  test('provider CLIs and descendants cannot access bot credentials or state in chat and Growth', {
    skip: process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch),
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-provider-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const testCli = path.join(dir, 'probe.mjs');
    fs.writeFileSync(testCli, `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import { execFileSync } from 'node:child_process';
      const { config, workspace, secrets, mcp } = JSON.parse(process.argv[2]);
      const provider = process.env.AGENT_PROVIDER;
      for (const key of ['DISCORD_BOT_TOKEN', 'CONFIG_DIR', 'KAEDE_PROVIDER_SPEC', 'GROWTH_ISSUE_TOKEN', 'GROWTH_API_KEY',
                         'GH_CONFIG_DIR', 'BOT_ADMIN_IDS', 'GROWTH_ADMIN_IDS', 'PERMISSION_AUTO_APPROVE', 'GH_TOKEN']) {
        assert.equal(process.env[key], undefined);
      }
      assert.equal(process.env.CODEX_API_KEY, provider === 'codex' ? 'test-codex' : undefined);
      assert.equal(process.env.ANTHROPIC_API_KEY, provider === 'claude' ? 'test-claude' : undefined);
      assert.equal(process.env.SERVICE_KEY, provider === 'acp' ? 'test-acp' : undefined);
      for (const name of secrets) {
        const file = path.join(config, name);
        assert.throws(() => fs.readFileSync(file), {code: 'EACCES'});
        assert.throws(() => fs.writeFileSync(file, 'oops'), {code: 'EACCES'});
      }
      assert.throws(() => fs.readdirSync(config), {code: 'EACCES'});
      assert.throws(() => execFileSync('/bin/cat', [path.join(config, '.env')], {stdio:'pipe'}));
      fs.writeFileSync(path.join(process.env.HOME, '.' + provider, 'auth'), 'session');
      fs.writeFileSync(path.join(process.env.TMPDIR, 'tmpfile'), 'tmp');
      const chat = path.join(workspace, 'chat');
      if (process.argv[3] === 'chat') {
        fs.writeFileSync(chat, 'normal');
        if (mcp) {
          const input = JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{
            protocolVersion:'2025-03-26',clientInfo:{name:'test',version:'1'},capabilities:{}
          }}) + '\\n';
          const result = execFileSync(mcp.command, mcp.args, {
            input, env:{...process.env,...mcp.env}, encoding:'utf8',timeout:10000,
          });
          assert.match(result,/kaede-mcp/);
        }
      } else {
        assert.throws(() => fs.readFileSync(chat), {code:'EACCES'});
        assert.throws(() => fs.writeFileSync(chat, 'oops'), {code:'EACCES'});
      }
      console.log('ok');
    `);
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      "import { launchRestricted } from './src/core/isolation.ts'; launchRestricted(process.env.TEST_ENTRY, ['provider-runtime']);"], {
      env: {
        PATH: process.env.PATH, AGENT: 'provider-isolation-test-' + process.pid, AGENT_PROVIDER: 'acp',
        WORKSPACE_DIR: path.join(dir, 'workspace'), CONFIG_DIR: path.join(dir, 'config'), TEMPORARY_DIR: path.join(dir, 'tmp'),
        DISCORD_BOT_TOKEN: 'private', GH_TOKEN: 'private', GROWTH_PUSH: '1', GROWTH_API_KEY: 'private',
        GROWTH_ISSUE_TOKEN: 'private', BOT_ADMIN_IDS: '99999', GROWTH_ADMIN_IDS: '11111', PERMISSION_AUTO_APPROVE: '*',
        ACP_ENV_SERVICE_KEY: 'test-acp', ACP_ENV_DISCORD_BOT_TOKEN: 'private',
        CODEX_PATH: path.resolve('tests/fixtures/growth-cli.mjs'), ACP_COMMAND: testCli,
        TEST_ENTRY: fileURLToPath(import.meta.url),
      },
      timeout: 60000,
    });
  });
}
