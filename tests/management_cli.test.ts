import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { resolveBotEnv } from '../src/core/config.js';
import { chatInstructions, readConversation } from '../src/core/customization.js';
import { Cancelled, OperatorError, terminal, type ConsoleIO } from '../src/cli/dialog.js';
import { locations, read, tree, transaction } from '../src/cli/files.js';
import { doctor } from '../src/cli/inspect.js';
import { cliLogin } from '../src/cli/login.js';
import { backup, restore, saveWizard } from '../src/cli/manage.js';
import { selectSnapshot, stageRestore } from '../src/cli/snapshots.js';
import { git } from '../src/growth/workspace.js';
import { workspaceSummary } from '../src/growth/health.js';

const script = path.resolve('src/cli/index.ts');
const token = 'SAMPLE-token#with=META';
const apiKey = 'private-test-key';
const baseFiles = ['AGENTS.md', 'config.json', 'personality.md', 'prompts/commands/summary.prompt.md'];
const scheduledFiles = [...baseFiles, 'prompts/schedules/daily.md'];
const basic = [
  'codex', 'key', apiKey, '', // AI
  token, '', '', // Discord
  '5', '短く答えます。', '', // personality and clarification
  '', '', '', // tools, voice, growth
  '3', 'language', 'ja', '3', 'style', '簡潔', '1',
];

// Use the same offline Discord response in the wizard and spawned CLI processes.
async function discordApplication(url: string) {
  if (url !== 'https://discord.com/api/v10/applications/@me') throw new Error('unexpected network request');
  return Response.json({ owner: { id: '123' } });
}
const preload = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = ' + discordApplication.toString());

function fixture(t: TestContext) {
  const network = t.mock.method(globalThis, 'fetch', discordApplication);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync('templates', path.join(root, 'templates'), { recursive: true });
  const p = locations(root, 'sakura');
  const cli = (args: string[], answers: string[] = [], status = 0, env: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--import', preload, script, ...args], {
      cwd: root, input: answers.join('\n') + '\n', encoding: 'utf8', timeout: 15000,
      env: { PATH: process.env.PATH, HOME: root, DISCORD_BOT_TOKEN: 'other-token', ...env },
    });
    const output = result.stdout + result.stderr;
    assert.doesNotMatch(output, /SAMPLE-token|private-test-key|other-token/);
    assert.equal(result.status, status, output);
    return output;
  };
  return { root, p, cli, network };
}

function input(answers: string[] = ['y']): ConsoleIO {
  const lines = [...answers];
  return {
    print: text => assert.doesNotMatch(text, /SAMPLE-token|private-test-key/),
    read: async (prompt, hidden) => {
      assert.doesNotMatch(prompt, /SAMPLE-token|private-test-key/);
      const answer = lines.shift();
      if (answer === apiKey || answer === token) assert.equal(hidden, true);
      return answer;
    },
  };
}

test('first setup skips the menu, creates a bot without echoing secrets and works with list and doctor', t => {
  const { root, p, cli } = fixture(t);
  const output = cli(['setup'], ['../bad', 'sakura', ...basic]);
  assert.match(output, /Bot 名（英数字/);
  assert.doesNotMatch(output, /操作を選択してください|新規作成しますか/);
  assert.ok(output.includes([
    '【1/4 AI】', 'AI プロバイダー', '  1) codex', '  2) claude', '  3) antigravity', '  4) copilot', '  5) acp',
    '番号 [1] > ', '',
    '認証方式', '  1) CLI でログイン', '  2) API キー', '番号 [1] > ', '',
    'CODEX_API_KEY（非表示） > ', '',
  ].join('\n') + '\n'));
  assert.match(output, /モデル名\n  1\) プロバイダーの既定モデル\n  2\) gpt-6\.3-astra/);
  assert.ok(output.includes([
    '番号 [1] > ', '', '【2/4 Discord】', 'Discord アプリの所有者を Bot 管理者に自動登録します。',
    'トークンの発行先（新しいアプリケーション → Bot → Token）',
    'https://discord.com/developers/applications', 'Discord Bot トークン（非表示） > ', '', '応答モード',
  ].join('\n')));
  assert.doesNotMatch(output, /\n{3,}/);
  assert.match(output, /設定を保存しました/);
  assert.match(output, /npm run start -- sakura/);
  assert.match(output, /Git ローカルに作成/);
  assert.match(output, /成長機能の利用レベル/);
  assert.doesNotMatch(output, /GROWTH/);
  assert.equal(execFileSync('git', ['remote'], { cwd: p.work, encoding: 'utf8' }), '');
  assert.match(output, /閲覧権限の異なるチャンネル/);
  assert.match(output, /global .*全サーバー/);
  assert.match(output, /別のサーバーの返答.*DM は共有しません/);
  const env = resolveBotEnv(p.id, {}, root);
  assert.equal(env.DISCORD_BOT_TOKEN, token);
  assert.equal(env.CODEX_API_KEY, apiKey);
  assert.equal(env.BOT_ADMIN_IDS, '123');
  assert.equal(env.RESPONSE_MODE, 'mention');
  assert.equal(env.SESSION_SCOPE, 'server');
  assert.equal(env.PERMISSION_AUTO_APPROVE, '');
  const instructions = read(path.join(p.work, 'AGENTS.md'));
  assert.match(instructions, /prompts\/commands\//);
  assert.match(instructions, /growth\/interests\.json/);
  for (const dir of ['docs', 'tests', 'skills', 'functions', 'growth', 'knowledge']) {
    assert.equal(fs.existsSync(path.join(p.work, dir)), false, dir);
  }
  assert.equal(read(path.join(p.work, 'personality.md')), '短く答えます。\n');
  assert.deepEqual(JSON.parse(read(path.join(p.work, 'config.json'))), { language: 'ja', replyStyle: '簡潔' });
  for (const name of ['.env', 'policy.json']) assert.equal(fs.statSync(path.join(p.state, name)).mode & 0o777, 0o600);
  assert.doesNotMatch(read(path.join(p.state, 'policy.json')), /SAMPLE-token|private-test-key/);
  const files = execFileSync('git', ['ls-files'], { cwd: p.work, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(files.sort(), scheduledFiles);
  assert.match(cli(['list']), /sakura.*codex.*関数/);
  if (process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch)) {
    assert.match(cli(['doctor', p.id]), /✅ Discord トークン/);
  }
  fs.writeFileSync(path.join(p.work, 'config.json'), '{"unknown":"SAMPLE-token"}');
  assert.match(cli(['doctor', p.id], [], 1), /⚠️ 会話設定/);
});

test('Claude setup preserves existing tokens by default and clears them on an explicit login change', async t => {
  const { root, p } = fixture(t);
  await saveWizard(choose({ 'AI プロバイダー': 'claude', 'Discord Bot': token }, ['details', 'git', 'n']), root, p.id);
  const file = path.join(p.state, '.env');
  const original = read(file);
  const env = () => resolveBotEnv(p.id, {}, root);
  const setup = async (mode = '') => {
    const io = choose({ '変更する項目': 'ai', '認証方式': mode, ANTHROPIC_API_KEY: apiKey });
    const lines: string[] = [];
    await saveWizard({ ...io, print: s => lines.push(s) }, root, p.id);
    assert.doesNotMatch(lines.join('\n'), /SAMPLE-token|private-test-key|other-token/);
    return lines.join('\n');
  };
  for (const key of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN']) {
    const saved = original + key + '=other-token\n';
    fs.writeFileSync(file, saved);
    await setup();
    assert.equal(read(file), saved);
    assert.equal(cliLogin(env()), undefined);
    assert.match(await setup('cli'), /npm run login -- sakura/);
    assert.equal(env()[key], undefined);
    assert.equal(cliLogin(env())?.command, 'claude');
  }
  fs.writeFileSync(file, original + 'CLAUDE_CODE_OAUTH_TOKEN=other-token\nANTHROPIC_AUTH_TOKEN=other-token\n');
  await setup('key');
  assert.equal(env().ANTHROPIC_API_KEY, apiKey);
  assert.equal(env().CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(env().ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(cliLogin(env()), undefined);
  await setup('cli');
  assert.equal(env().ANTHROPIC_API_KEY, undefined);
  assert.equal(cliLogin(env())?.command, 'claude');
  assert.equal(env().DISCORD_BOT_TOKEN, token);
});

test('login gives the provider exclusive stdin and the selected bot home, never inherited credentials', t => {
  const { p, root, cli } = fixture(t);
  const home = path.join(p.state, 'home');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const env = { PATH: bin, HOME: root, AGENT: 'wrong', CLAUDE_CONFIG_DIR: root, CODEX_HOME: root,
    CLAUDE_CODE_OAUTH_TOKEN: 'other-token', GITHUB_TOKEN: 'other-token', SSH_CONNECTION: 'remote' };
  const setup = cli(['setup', p.id], ['y', 'claude', 'cli', ...basic.slice(3)]);
  assert.match(setup, /npm run login -- sakura/);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  assert.match(cli(['doctor', p.id], [], 1), /npm run login -- sakura/);
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh
set -e
test "$*" = "auth login"
test "$HOME" = "$PWD"
test "$CLAUDE_CONFIG_DIR" = "$HOME/.claude"
test -z "$DISCORD_BOT_TOKEN$GITHUB_TOKEN$CLAUDE_CODE_OAUTH_TOKEN$CODEX_HOME"
read -r code
test "$code" = "terminal-input"
echo '{}' > "$CLAUDE_CONFIG_DIR/.credentials.json"
`, { mode: 0o700 });
  assert.match(cli(['login', p.id], ['terminal-input'], 0, env), /npm run doctor -- sakura/);
  assert.ok(fs.existsSync(path.join(home, '.claude/.credentials.json')));
  assert.equal(fs.existsSync(path.join(root, '.credentials.json')), false);
  if (process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch)) {
    assert.match(cli(['doctor', p.id]), /✅ AI の認証/);
  }
  assert.match(cli(['login', p.id], ['bad-code'], 1, env), /完了できません/);
  assert.match(cli(['login', '../wrong'], [], 1, env), /npm run list/);
});

test('login routes SSH sessions, skips keys and refuses redirected authentication storage', async t => {
  const { p, root, cli } = fixture(t);
  const bin = path.join(root, 'bin');
  const home = path.join(p.state, 'home');
  const env = { PATH: bin, SSH_TTY: '/dev/pts/1', AGENT: p.id };
  fs.mkdirSync(bin);
  await saveWizard(input(['y', ...basic]), root, p.id);
  assert.match(cli(['login'], [], 0, env), /設定済み/);
  assert.equal(fs.existsSync(home), false);
  fs.writeFileSync(path.join(p.state, '.env'), 'DISCORD_BOT_TOKEN=test');
  fs.symlinkSync(root, home);
  assert.match(cli(['login'], [], 1, env), /リンク/);
  fs.unlinkSync(home);
  for (const [provider, command, args, target] of [
    ['codex', 'codex', 'login --device-auth', 'test "$CODEX_HOME" = "$HOME/.codex"\ntest -d "$CODEX_HOME"\necho "{}" > "$CODEX_HOME/auth.json"'],
    ['antigravity', 'agy', 'login --no-browser', '/bin/mkdir "$HOME/.gemini"'],
    ['copilot', 'copilot', 'login', '/bin/mkdir "$HOME/.copilot"'],
  ]) {
    fs.writeFileSync(path.join(p.state, 'policy.json'), JSON.stringify({ AGENT_PROVIDER: provider }));
    fs.writeFileSync(path.join(bin, command), '#!/bin/sh\nset -e\ntest "$*" = "' + args + '"\n' + target, { mode: 0o700 });
    assert.match(cli(['login'], [], 0, env), /ログイン先を確認/);
  }
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(home, '.codex')).mode & 0o777, 0o700);
});

test('setup is the only bot configuration command and defaults to cancelling an unknown name', t => {
  const { root, p, cli } = fixture(t);
  const scripts = JSON.parse(read('package.json')).scripts;
  assert.equal(scripts.init, undefined);
  assert.match(scripts.setup, /index\.ts setup$/);
  const before = fs.readdirSync(root);
  const help = cli(['setup', '--help']);
  assert.match(help, /npm run setup \[-- Bot名\]/);
  assert.match(help, /npm run start -- Bot名/);
  assert.doesNotMatch(help, /npm run init/);
  assert.match(cli(['init', p.id], [], 1), /npm run setup/);
  assert.match(cli(['list']), /npm run setup/);
  const cancel = cli(['setup', p.id], ['']);
  assert.match(cancel, /sakura を新規作成しますか.*\[n\]/);
  assert.doesNotMatch(cancel, /AI プロバイダー/);
  const first = cli(['setup'], [':cancel']);
  assert.match(first, /Bot 名（英数字/);
  assert.match(first, /中止しました/);
  assert.doesNotMatch(first, /新しい Bot を作成|変更する項目/);
  assert.deepEqual(fs.readdirSync(root), before);
});

test('the setup menu can go back and switch bots without changing the previous selection', async t => {
  const { root, cli } = fixture(t);
  await saveWizard(choose({ 'Discord Bot': token }), root, 'new');
  const exit = cli(['setup'], ['3']);
  assert.match(exit, /1\) 新しい Bot を作成\s+2\) new を設定\s+3\) 終了/);
  assert.doesNotMatch(exit, /Bot 名|変更する項目/);
  await saveWizard(input(['', 'exit', ...basic]), root);
  const output = cli(['setup'], ['2', ':back', '3', '5', '4', '1']);
  assert.match(output, /2\) exit を設定\s+3\) new を設定\s+4\) 終了/);
  assert.doesNotMatch(output, /新規作成しますか|discord\.com\/developers|Discord Bot トークン.*非表示/);
  assert.match(output, /設定を保存しました/);
  assert.equal(resolveBotEnv('exit', {}, root).ENABLE_FUNCTION_TOOLS, '1');
  assert.equal(resolveBotEnv('new', {}, root).ENABLE_FUNCTION_TOOLS, '0');
  const named = cli(['setup', 'new'], ['5', '1', '1']);
  assert.match(named, /変更する項目/);
  assert.match(named, /番号 \[1\] > \n\n管理ツール\n  1\) 関数と定期タスク/);
  assert.doesNotMatch(named, /新しい Bot を作成|新規作成しますか/);
  assert.equal(resolveBotEnv('new', {}, root).ENABLE_FUNCTION_TOOLS, '1');
  const discord = cli(['setup', 'new'], ['discord', ':cancel']);
  assert.ok(discord.includes('既存のアプリケーションを選択 → Bot → Token）\nhttps://discord.com/developers/applications'));
  assert.doesNotMatch(discord, /新しいアプリケーション|管理者に自動登録/);
});

test('setup refuses incomplete or unreadable existing settings before asking to create a bot', async t => {
  const { root, p } = fixture(t);
  const io = input();
  const prompts = t.mock.method(io, 'read');
  fs.mkdirSync(p.work, { recursive: true });
  fs.writeFileSync(path.join(p.work, 'notes'), 'preserve this');
  await assert.rejects(saveWizard(io, root, p.id), /保存先/);
  fs.mkdirSync(p.state, { recursive: true });
  fs.writeFileSync(path.join(p.state, '.env'), 'DISCORD_BOT_TOKEN=' + token);
  await assert.rejects(saveWizard(io, root, p.id), /保存先/);
  fs.writeFileSync(path.join(p.state, 'policy.json'), '{');
  await assert.rejects(saveWizard(io, root, p.id), /policy\.json.*バックアップ/);
  assert.equal(prompts.mock.callCount(), 0);
  assert.equal(read(path.join(p.state, 'policy.json')), '{');
  assert.equal(read(path.join(p.state, '.env')), 'DISCORD_BOT_TOKEN=' + token);
  assert.deepEqual(fs.readdirSync(p.work), ['notes']);
});

test('wizard supports retries, cancellation, EOF and safe name handling before writes', t => {
  const { root, p, cli } = fixture(t);
  const before = fs.readdirSync(root);
  assert.match(cli(['setup', p.id], ['y', 'claude', ':back', 'acp', ':cancel']), /中止/);
  assert.match(cli(['setup', p.id], ['y', 'copilot']), /中止/);
  assert.match(cli(['setup', p.id], ['y', ...basic.slice(0, -1), 'n']), /中止/);
  cli(['setup', '../unsafe'], [], 1);
  assert.deepEqual(fs.readdirSync(root), before);
});

function interactiveSetup(t: TestContext) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  const io = terminal(stdin, stdout);
  t.after(() => io.close());
  let log = '';
  stdout.on('data', chunk => { log += chunk; });
  const screen = () => stripVTControlCharacters(log);
  const send = async (keys: string) => {
    const start = log.length;
    stdin.write(keys);
    await new Promise<void>(resolve => setImmediate(resolve));
    return stripVTControlCharacters(log.slice(start));
  };
  return { io, send, screen };
}

test('TTY setup selects with arrows, goes back, and saves without typing option numbers', { timeout: 10000 }, async t => {
  const { root, p } = fixture(t);
  const { io, send, screen } = interactiveSetup(t);
  const up = '\x1b[A', down = '\x1b[B', left = '\x1b[D';
  const save = saveWizard(io, root, p.id);
  assert.match(screen(), /新規作成しますか[\s\S]*› いいえ/);
  assert.match(await send('y\r'), /› いいえ[\s\S]*文字入力は不要/);
  assert.match(await send(up + '\r'), /【1\/4 AI】\n◆ AI プロバイダー\n  › codex/);
  assert.match(await send(down + '\r'), /✓ AI プロバイダー　claude\n\n◆ 認証方式/);
  assert.match(await send(left), /◆ AI プロバイダー\n  › codex/);
  assert.match(await send('\r'), /✓ AI プロバイダー　codex\n\n◆ 認証方式/);
  assert.match(await send('\r'), /◆ モデル名\n  › プロバイダーの既定モデル/);
  assert.match(await send(down + '\r' + token + '\r'), /✓ モデル名　gpt-6\.3-astra\n\n【2\/4 Discord】/);
  assert.match(await send('\r'.repeat(7)), /◆ 保存前の操作[\s\S]*› 中止する/);
  assert.match(await send('1\r'), /› 中止する[\s\S]*文字入力は不要/);
  assert.equal(fs.existsSync(p.state), false);
  await send(down + '\r');
  await save;
  assert.doesNotMatch(screen(), /番号 \[|SAMPLE-token|private-test-key/);
  const env = resolveBotEnv(p.id, {}, root);
  assert.equal(env.DISCORD_BOT_TOKEN, token);
  assert.equal(env.AGENT_PROVIDER, 'codex');
  assert.equal(env.AGENT_MODEL, 'gpt-6.3-astra');
});

test('TTY setup handles Ctrl+C at a menu without writing any files', async t => {
  const { root, p } = fixture(t);
  const { io, send } = interactiveSetup(t);
  const cancelled = assert.rejects(saveWizard(io, root), Cancelled);
  assert.match(await send(p.id + '\r'), /◆ AI プロバイダー/);
  await send('\x03');
  await cancelled;
  assert.equal(fs.existsSync(p.work), false);
  assert.equal(fs.existsSync(p.state), false);
});

test('TTY setup keeps a previously saved model outside the current Codex suggestions', async t => {
  const { root, p } = fixture(t);
  await saveWizard(choose({ 'Discord Bot': token, ...manual('モデル名', 'gpt-5.5') }), root, p.id);
  const { io, send } = interactiveSetup(t);
  const save = saveWizard(io, root, p.id);
  const ai = await send('\x1b[B\r\r\r');
  assert.match(ai, /› 現在のモデル（gpt-5\.5）/);
  assert.match(await send('\r'), /› 中止する/);
  await send('\x1b[B\r');
  await save;
  assert.equal(resolveBotEnv(p.id, {}, root).AGENT_MODEL, 'gpt-5.5');
});

test('TTY does not echo secrets pasted together with the preceding visible answer', async t => {
  const { p, root } = fixture(t);
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const stdout = new PassThrough();
  const io = terminal(stdin, stdout);
  t.after(() => io.close());
  let log = '';
  stdout.on('data', chunk => { log += chunk; });
  const save = saveWizard(io, root, p.id);
  stdin.write(['y', ...basic].join('\r') + '\r');
  await save;
  assert.match(log, /codex/);
  assert.doesNotMatch(log, /SAMPLE-token|private-test-key/);
  const env = resolveBotEnv(p.id, {}, root);
  assert.equal(env.DISCORD_BOT_TOKEN, token);
  assert.equal(env.CODEX_API_KEY, apiKey);
});

test('setup retains credentials and custom files, and never adds existing contents to Git', async t => {
  const { root, p } = fixture(t);
  await saveWizard(input(['y', ...basic.slice(0, -1), '3', 'git', 'n', '1']), root, p.id);
  fs.writeFileSync(path.join(p.work, 'notes'), 'private');
  await assert.rejects(saveWizard(input(['1', p.id]), root), /既に/);
  await saveWizard(choose({ '応答モード': 'keyword', 'キーワード': 'さくら' },
    ['3', 'style', 'その他（手入力）', '見出し付き', '3', 'git', 'y']), root, p.id);
  const env = resolveBotEnv(p.id, {}, root);
  assert.equal(env.CODEX_API_KEY, apiKey);
  assert.equal(env.DISCORD_BOT_TOKEN, token);
  assert.equal(env.RESPONSE_KEYWORDS, 'さくら');
  assert.equal(read(path.join(p.work, 'notes')), 'private');
  assert.equal(JSON.parse(read(path.join(p.work, 'config.json'))).replyStyle, '見出し付き');
  assert.equal(execFileSync('git', ['ls-files'], { cwd: p.work, encoding: 'utf8' }), '');
});

test('detailed wizard separates AI credentials and keeps only non-AI execution limits', async t => {
  const { root, p } = fixture(t);
  const detailed = [
    'y', ...basic.slice(0, 5), '', '', '', '', '', 'local', '',
    'custom', '12', 'y', 'custom', 'https://model.invalid/v1/chat/completions', 'その他（手入力）', 'local', apiKey, 'n',
    'y', 'y', '{"docs/a.md":{"required":["OK"]}}', 'example/child', 'n',
    '3', 'effort', 'medium', '3', 'approval', 'read',
    '3', 'schedule', 'off', 'Asia/Tokyo', '会話を簡潔に', '3', '2', '15', '3', '1',
  ];
  const io = input(detailed);
  const output = t.mock.method(io, 'print');
  await saveWizard(io, root, p.id);
  const summary = output.mock.calls.map(call => call.arguments[0]).join('\n');
  assert.match(summary, /ボイスチャット.*Irodori-TTS v5 PDD2.*CPU/);
  assert.match(summary, /npm run voice:setup$/m);
  assert.equal(resolveBotEnv(p.id, {}, root).VOICE_LOCAL_MODEL, 'pdd2');
  const installed = execFileSync('git', ['ls-files'], { cwd: p.work, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(installed.sort(), tree(p.template).files.sort());
  assert.ok(installed.includes('growth/interests.json'));
  assert.ok(installed.includes('knowledge/conversation.md'));
  assert.equal(fs.existsSync(path.join(p.work, 'growth/exercises')), false);
  const env = resolveBotEnv(p.id, {}, root);
  assert.equal(env.GROWTH_API_KEY, apiKey);
  assert.equal(env.VOICE_ENABLED, '1');
  assert.equal(env.VOICE_API_BASE_URL, undefined);
  assert.equal(env.GROWTH_ADMIN_IDS, '12');
  assert.equal(env.GROWTH_MAX_EXPERIMENTS, '3');
  assert.equal(env.GROWTH_MAX_COMMITS_PER_DAY, '2');
  assert.equal(env.GROWTH_MAX_RUNTIME_MINUTES, '15');
  assert.equal(env.GROWTH_MAX_RETRIES, '3');
  assert.equal(env.GROWTH_CURIOSITY_ENABLED, '1');
  assert.equal(env.GROWTH_TRAINING_ENABLED, '0');
  assert.equal(env.GROWTH_SOURCE_ENABLED, '1');
  assert.equal(env.GROWTH_AUTO_APPLY, '1');
  assert.equal(env.GROWTH_PUSH, '0');
  assert.equal(env.GROWTH_CRON, 'off');
  assert.doesNotMatch(read(path.join(p.state, 'policy.json')), /private-test-key|GROWTH_MAX_AI_CALLS/);
});

test('authenticated backup scope, restore preview, integrity failure and prior-version rollback', async t => {
  const { root, p, cli } = fixture(t);
  await saveWizard(input(['y', ...basic]), root, p.id);
  fs.writeFileSync(path.join(p.state, 'history'), 'private');
  const result = cli(['backup', p.id]);
  const id = fs.readdirSync(p.backups)[0];
  const data = path.join(p.backups, id, 'data');
  assert.ok(result.includes(id));
  assert.deepEqual(fs.readdirSync(data).sort(), ['.env', 'policy.json', 'workspace']);
  assert.equal(fs.statSync(path.join(data, '.env')).mode & 0o777, 0o600);
  const file = path.join(p.work, 'personality.md');
  fs.writeFileSync(file, 'new');
  assert.match(cli(['restore', p.id, id], ['n']), /中止/);
  assert.equal(read(file), 'new');
  assert.match(cli(['restore', p.id], ['y']), /復元しました/);
  assert.equal(read(file), '短く答えます。\n');
  assert.equal(read(path.join(p.state, 'history')), 'private');
  assert.equal(fs.readdirSync(p.backups).length, 2);
  fs.writeFileSync(path.join(data, 'workspace', 'personality.md'), 'tampered');
  await assert.rejects(restore(input(), p, id), /整合性/);
  assert.equal(read(file), '短く答えます。\n');
  await assert.rejects(restore(input(), p, '../outside'));
});

test('broken settings are preserved separately and cannot poison the next automatic restore', async t => {
  const { root, p } = fixture(t);
  await saveWizard(choose({ 'Discord Bot': token }, ['details', 'git', 'n']), root, p.id);
  await backup(input(), p);
  const [good] = fs.readdirSync(p.backups);
  const config = path.join(p.work, 'config.json');
  const original = read(config);
  fs.writeFileSync(config, '{broken');
  await restore(input(), p);
  assert.equal(read(config), original);
  const partial = fs.readdirSync(p.backups).find(id => id.startsWith('incomplete-'))!;
  assert.equal(read(path.join(p.backups, partial, 'workspace', 'config.json')), '{broken');
  assert.equal(fs.readdirSync(p.backups).length, 2);
  const policy = path.join(p.state, 'policy.json');
  fs.writeFileSync(policy, '{"AGENT_PROVIDER":"invalid"}');
  const lines: string[] = [];
  await backup({ ...input(), print: line => lines.push(line) }, p);
  assert.match(lines.join(''), /復元対象外.*incomplete-/);
  await restore(input(), p);
  assert.equal(resolveBotEnv(p.id, {}, root).AGENT_PROVIDER, 'codex');
  const names = fs.readdirSync(p.backups);
  assert.deepEqual(names.filter(id => !id.startsWith('incomplete-')), [good]);
  assert.equal(names.length, 4);
});

test('publication and restore require a configured token and both bounded conversation files', async t => {
  const { root, p } = fixture(t);
  await saveWizard(choose({ 'Discord Bot': token }, ['details', 'git', 'n']), root, p.id);
  const config = read(path.join(p.work, 'config.json'));
  const limit = 16 * 1024;
  fs.writeFileSync(path.join(p.work, 'personality.md'), 'x'.repeat(limit));
  await backup(input(), p);
  const [good] = fs.readdirSync(p.backups);
  assert.equal(selectSnapshot(p, input().print), good);
  const old = '20991231T235959999Z';
  const dir = path.join(p.backups, old);
  const data = path.join(dir, 'data');
  for (const [file, value] of [
    ['.env', ''], ['.env', 'DISCORD_BOT_TOKEN="   "'], ['.env', 'DISCORD_BOT_TOKEN=your_bot_token_here'],
    ['workspace/config.json', config + ' '.repeat(limit)],
    ['workspace/personality.md', undefined], ['workspace/personality.md', 'あ'.repeat(5500)],
  ] as const) {
    fs.cpSync(path.join(p.backups, good), dir, { recursive: true });
    if (value === undefined) fs.unlinkSync(path.join(data, file));
    else fs.writeFileSync(path.join(data, file), value);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ bot: p.id, digest: tree(data).digest }));
    assert.equal(selectSnapshot(p, input().print), good);
    const stage = fs.mkdtempSync(path.join(root, 'test-'));
    assert.throws(() => stageRestore(p, old, stage), /この世代/);
  }
  fs.writeFileSync(path.join(p.state, '.env'), '');
  const lines: string[] = [];
  await backup({ ...input(), print: line => lines.push(line) }, p);
  assert.match(lines.join(''), /復元対象外.*incomplete-/);
});

test('only intact legacy snapshots with invalid settings can be skipped in automatic selection', async t => {
  const { root, p } = fixture(t);
  await saveWizard(choose({ 'Discord Bot': token }, ['details', 'git', 'n']), root, p.id);
  await backup(input(), p);
  const [good] = fs.readdirSync(p.backups);
  const old = '20991231T235959999Z';
  const dir = path.join(p.backups, old);
  const data = path.join(dir, 'data');
  fs.cpSync(path.join(p.backups, good), dir, { recursive: true });
  const config = path.join(data, 'workspace', 'config.json');
  fs.writeFileSync(config, '{"invalid":"private-test-key"}');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ bot: p.id, digest: tree(data).digest }));
  const file = path.join(p.work, 'personality.md');
  const original = read(file);
  fs.writeFileSync(file, 'new');
  await assert.rejects(restore(input(), p, old), /この世代/);
  assert.equal(read(file), 'new');
  const lines: string[] = [];
  await restore({ ...input(), print: s => lines.push(s) }, p);
  assert.match(lines[0], new RegExp(old + '.*復元候補'));
  assert.ok(lines[1].includes(good));
  assert.doesNotMatch(lines.join(''), /private-test-key/);
  assert.equal(read(file), original);
  fs.writeFileSync(config, 'changed after backup');
  await assert.rejects(restore(input(), p), /整合性/);
  assert.equal(read(file), original);
});

test('reject links, unsafe templates and conflicting storage domains, roll back partial publication', async t => {
  const { root, p } = fixture(t);
  fs.writeFileSync(path.join(p.template, '.env'), 'PRIVATE');
  await assert.rejects(saveWizard(input(['y', ...basic]), root, p.id), /テンプレート/);
  assert.equal(fs.existsSync(p.work), false);
  fs.unlinkSync(path.join(p.template, '.env'));
  await saveWizard(input(['y', ...basic]), root, p.id);
  fs.symlinkSync(p.state, path.join(p.work, 'escape'));
  await assert.rejects(backup(input(), p), /リンク/);
  assert.equal(fs.existsSync(p.backups), false);
  await assert.rejects(transaction(p, async (stage, move) => {
    move(p.work, path.join(stage, 'original'));
    move(path.join(stage, 'missing'), p.state);
  }));
  assert.equal(fs.existsSync(path.join(p.work, 'AGENTS.md')), true);
});

test('management recovers a crashed lock but preserves interrupted file moves for review', async t => {
  const { root, p } = fixture(t);
  const crash = (publish: boolean) => spawnSync(process.execPath, [
    '--import', 'tsx', '--input-type=module', '-e', `
      import fs from 'node:fs';
      import path from 'node:path';
      import { locations, transaction } from './src/cli/files.ts';
      const p = locations(process.argv[1], process.argv[2]);
      await transaction(p, async (stage, move) => {
        const draft = path.join(stage, 'draft');
        fs.writeFileSync(draft, 'new');
        if (process.argv[3] === 'true') move(draft, path.join(p.work, 'personality.md'), true);
        process.exit(76);
      }).catch(() => process.exit(77));
    `, root, p.id, String(publish),
  ], { timeout: 10000 }).status;
  await transaction(p, async () => {
    assert.equal(crash(false), 77);
    await assert.rejects(transaction(p, async () => {}), /他の管理処理/);
  });
  assert.equal(crash(false), 76);
  await saveWizard(choose({ 'Discord Bot': token }), root, p.id);
  const file = path.join(p.work, 'personality.md');
  const original = read(file);
  assert.equal(crash(true), 76);
  assert.equal(read(file), 'new');
  const stage = fs.readdirSync(root).find(name => fs.existsSync(path.join(root, name, 'moves.jsonl')))!;
  const saved = path.join(root, stage, 'prior-0');
  assert.equal(read(saved), original);
  const journal = read(path.join(root, stage, 'moves.jsonl'));
  assert.match(journal, /prior-0/);
  assert.doesNotMatch(journal, /SAMPLE-token/);
  const messages: string[] = [];
  assert.equal(await doctor({ ...input(), print: line => messages.push(line) }, root, p.id), false);
  assert.ok(messages.some(line => line.includes(stage)));
  assert.throws(() => resolveBotEnv(p.id, {}, root), /doctor/);
  await assert.rejects(transaction(p, async () => {}), /moves\.jsonl/);
  await assert.rejects(saveWizard(choose({}), root, p.id), /moves\.jsonl/);
  await transaction(locations(root, 'other'), async () => {});
  assert.equal(read(saved), original);
  assert.equal(read(file), 'new');
});

test('a partially published credential change stops only the target bot', async t => {
  const { root, p } = fixture(t);
  for (const bot of [p, locations(root, p.id + '2')]) {
    fs.mkdirSync(bot.state, { recursive: true });
    fs.writeFileSync(path.join(bot.state, '.env'), 'GROWTH_API_KEY=old');
    fs.writeFileSync(path.join(bot.state, 'policy.json'), '{"GROWTH_CHAT_URL":"https://old.invalid"}');
  }
  await transaction(p, async (stage, move) => {
    fs.writeFileSync(path.join(stage, '.env'), 'GROWTH_API_KEY=new');
    move(path.join(stage, '.env'), path.join(p.state, '.env'), true);
    assert.throws(() => resolveBotEnv(p.id, {}, root), /doctor/);
    assert.equal(resolveBotEnv(p.id + '2', {}, root).GROWTH_API_KEY, 'old');
    fs.writeFileSync(path.join(stage, 'policy.json'), '{"GROWTH_CHAT_URL":"https://new.invalid"}');
    move(path.join(stage, 'policy.json'), path.join(p.state, 'policy.json'), true);
  });
  const updated = resolveBotEnv(p.id, {}, root);
  assert.equal(updated.GROWTH_CHAT_URL, 'https://new.invalid');
  assert.equal(updated.GROWTH_API_KEY, 'new');
});

test('incomplete state survives recovery and backup preserves large binary files', async t => {
  const { root, p } = fixture(t);
  await saveWizard(input(['y', ...basic]), root, p.id);
  const target = path.join(p.work, 'asset.bin');
  const bytes = Buffer.alloc(200000, 0xfa);
  fs.writeFileSync(target, bytes);
  await backup(input(), p);
  fs.unlinkSync(path.join(p.state, '.env'));
  fs.writeFileSync(target, 'new');
  await restore(input(), p);
  const incomplete = fs.readdirSync(p.backups).find(v => v.startsWith('incomplete-'));
  assert.ok(incomplete);
  assert.equal(read(path.join(p.backups, incomplete, 'workspace', 'asset.bin')), 'new');
  assert.deepEqual(fs.readFileSync(target), bytes);
  assert.equal(resolveBotEnv(p.id, {}, root).DISCORD_BOT_TOKEN, token);
});

test('credential rotation and choice of provider cover BYOK, Claude, ACP and Antigravity', async t => {
  const { root } = fixture(t);
  for (const [provider, setup] of [
    ['copilot', ['byok', 'https://api.invalid/v1', 'openai', apiKey, 'その他（手入力）', 'my-model']],
    ['claude', ['key', apiKey, '']],
    ['acp', ['example', '--acp', apiKey, '']],
    ['antigravity', ['', '']],
  ] as const) {
    const answers = ['y', provider, ...setup, ...basic.slice(4, -1), '3', 'git', 'n', '1'];
    await saveWizard(input(answers), root, provider);
    const paths = locations(root, provider);
    const env = resolveBotEnv(provider, {}, root);
    assert.equal(env.AGENT_PROVIDER, provider);
    assert.equal(env.DISCORD_BOT_TOKEN, token);
    assert.doesNotMatch(read(path.join(paths.state, 'policy.json')), /private-test-key/);
    if (provider === 'acp') assert.equal(env.ACP_ENV_API_KEY, apiKey);
    if (provider === 'claude') assert.equal(env.ANTHROPIC_API_KEY, apiKey);
    if (provider === 'copilot') assert.equal(env.COPILOT_PROVIDER_API_KEY, apiKey);
  }
});

function manual(label: string, value: string) {
  return { [label + '（手入力）']: value, [label]: 'その他（手入力）' };
}

// Confirm creation, then accept the defaults except for the named choices. In
// particular, secrets from another destination must never be suggested.
function choose(overrides: Record<string, string | undefined>, edits: string[] = []): ConsoleIO {
  let last = '';
  let reviewing = false;
  const remaining = [...edits, '1'];
  return {
    ...input(),
    read: async label => {
      assert.doesNotMatch(label, /SAMPLE-token|private-test-key/);
      assert.notEqual(label, last, 'unexpected retry: ' + label);
      last = label;
      if (label.includes('を新規作成しますか')) return 'y';
      if (label.startsWith('保存前の操作')) reviewing = true;
      if (reviewing) return remaining.shift();
      return Object.entries(overrides).find(([key]) => label.startsWith(key))?.[1] ?? '';
    },
  };
}

test('default setup registers the Discord application owner and only asks for the token as free text', async t => {
  const { root, p, network } = fixture(t);
  const io = choose({ 'Discord Bot': token });
  const prompts = t.mock.method(io, 'read');
  const log = t.mock.method(io, 'print');
  await saveWizard(io, root, p.id);
  assert.equal(network.mock.callCount(), 1);
  const [, request] = network.mock.calls[0].arguments;
  assert.equal(new Headers(request?.headers).get('Authorization'), 'Bot ' + token);
  assert.equal(request?.redirect, 'error');
  assert.ok(request?.signal instanceof AbortSignal);
  const [confirmation, ...labels] = prompts.mock.calls.map(c => c.arguments[0]);
  assert.match(confirmation, /sakura.*新規作成.*\[n\]/);
  assert.match(labels[0], /AI プロバイダー.*番号 \[1\]$/s);
  assert.deepEqual(labels.filter(s => !s.includes('\n番号') && !s.includes('(y/n)')).map(s => s.split('（')[0]),
    ['Discord Bot トークン']);
  assert.deepEqual(labels.map(label => label.split(/[（\n]/)[0]), [
    'AI プロバイダー', '認証方式', 'モデル名', 'Discord Bot トークン',
    '応答モード', '会話履歴の共有範囲', '性格と話し方', '不明点への対応', '管理ツール', 'ボイスチャット',
    '成長機能の利用レベル', '保存前の操作',
  ]);
  assert.ok(labels.at(-1)?.endsWith('[4]'));
  const output = log.mock.calls.map(call => call.arguments[0]).join('\n');
  assert.match(output, /【1\/4 AI】/);
  assert.match(output, /【4\/4 機能】/);
  assert.match(output, /Discord アプリの所有者を Bot 管理者に自動登録/);
  assert.match(output, /管理者 1人/);
  assert.match(output, /期限なしで保存/);
  assert.match(output, /料金が発生/);
  assert.match(output, /【保存内容の確認】/);
  assert.doesNotMatch(output, /GROWTH/);
  const env = resolveBotEnv(p.id, {}, root);
  assert.equal(env.BOT_ADMIN_IDS, '123');
  assert.equal(env.AGENT_PROVIDER, 'codex');
  assert.equal(env.AGENT_MODEL, '');
  assert.equal(env.PERMISSION_AUTO_APPROVE, '');
  assert.equal(env.GROWTH_ENABLED, '0');
  assert.equal(env.VOICE_ENABLED, '0');
  assert.equal(await git(p.work, ['remote']), '');
  assert.deepEqual((await git(p.work, ['ls-files'])).trim().split('\n').sort(), scheduledFiles);
});

test('changing the new bot token updates inherited admins to the team owner without repeating requests on :back', async t => {
  const { root, p, network } = fixture(t);
  const replacement = 'SAMPLE-token-replacement';
  network.mock.mockImplementation(async (_url, request) => Response.json(
    new Headers(request?.headers).get('Authorization') === 'Bot ' + replacement
      ? { team: { owner_user_id: '987654321012345678' }, owner: { id: '456' } }
      : { team: null, owner: { id: '123' } },
  ));
  await saveWizard(choose({ 'Discord Bot': token, '成長機能の利用レベル': 'local' }, [
    'edit', 'token', replacement, 'edit', ':back',
  ]), root, p.id);
  const env = resolveBotEnv(p.id, {}, root);
  assert.equal(network.mock.callCount(), 2);
  assert.equal(env.BOT_ADMIN_IDS, '987654321012345678');
  assert.equal(env.GROWTH_ADMIN_IDS, env.BOT_ADMIN_IDS);
});

test('keeping the token in review and editing an existing bot both preserve manual admins', async t => {
  const { root, p, network } = fixture(t);
  await saveWizard(choose({ 'Discord Bot': token }, [
    'edit', 'admin', '456,789', 'edit', 'token', '',
  ]), root, p.id);
  assert.equal(resolveBotEnv(p.id, {}, root).BOT_ADMIN_IDS, '456,789');
  await saveWizard(choose({ '変更する項目': 'discord', 'Discord Bot': 'SAMPLE-token-rotated' }), root, p.id);
  assert.equal(network.mock.callCount(), 1);
  const env = resolveBotEnv(p.id, {}, root);
  assert.equal(env.DISCORD_BOT_TOKEN, 'SAMPLE-token-rotated');
  assert.equal(env.BOT_ADMIN_IDS, '456,789');
});

test('setup rejects placeholder Discord tokens on entry and when reusing saved credentials', async t => {
  const { root, p, network } = fixture(t);
  const placeholder = 'your_bot_token_here';
  const credentials = path.join(p.state, '.env');
  const current = () => resolveBotEnv(p.id, {}, root).DISCORD_BOT_TOKEN;
  const answers = ['y', ...basic];
  answers.splice(answers.indexOf(token), 0, placeholder);
  await saveWizard(input(answers), root, p.id);
  assert.equal(current(), token);

  await saveWizard(input(['discord', '  ' + placeholder + ' ', '', '', '', '1']), root, p.id);
  assert.equal(current(), token);
  await assert.rejects(saveWizard(input(['details', 'back', 'edit', 'token', placeholder, ':cancel']), root, p.id), Cancelled);
  assert.equal(current(), token);

  fs.writeFileSync(credentials, 'DISCORD_BOT_TOKEN=' + placeholder);
  const io = input(['details', 'back', '', token, '1']);
  const prompts: string[] = [];
  await saveWizard({ ...io, read: (label, hidden) => {
    if (hidden) prompts.push(label);
    return io.read(label, hidden);
  } }, root, p.id);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts.join(' '), /空欄で維持|your_bot_token_here/);
  assert.equal(current(), token);
  assert.equal(network.mock.callCount(), 1);
});

test('unverified Discord ownership stops setup without exposing credentials or leaving files', async t => {
  const { root, p, network } = fixture(t);
  const before = fs.readdirSync(root);
  for (const [result, message] of [
    [new Error(token), /Discord に接続/],
    [new Response(token, { status: 401 }), /トークンが無効/],
    [new Response(token, { status: 503 }), /所有者を確認/],
    [new Response(token), /所有者を確認/],
    [Response.json({ owner: { id: '123,456' } }), /所有者を確認/],
    [Response.json({ team: {}, owner: { id: '123' } }), /所有者を確認/],
  ] as const) {
    network.mock.mockImplementationOnce(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    await assert.rejects(saveWizard(choose({ 'Discord Bot': token }), root, p.id), error => {
      assert.ok(error instanceof OperatorError);
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /SAMPLE-token/);
      return true;
    });
    assert.deepEqual(fs.readdirSync(root), before);
  }
});

test('review edits just the selected questions, keeping answers and synchronizing new growth defaults', async t => {
  const { root, p } = fixture(t);
  const io = choose({ 'Discord Bot': token, '成長機能の利用レベル': '3' }, [
    '2', '3', '2', // change just the model
    '2', '5', '123,456', // add admins after choosing growth
    '2', '6', '2', 'さくら', // keyword branch
    '2', '9', '3', // clarification
    '3', 'style', '2', // answer style
    '2', '11', '2', '', // local voice with the default model
  ]);
  const prompts = t.mock.method(io, 'read');
  const log = t.mock.method(io, 'print');
  await saveWizard(io, root, p.id);
  const output = log.mock.calls.map(call => call.arguments[0]).join('\n');
  assert.match(output, /管理者を登録しない場合.*\/restart.*\/function.*\/schedule/);
  assert.match(output, /Bot 以外の人なら誰でも/);
  const labels = prompts.mock.calls.map(c => c.arguments[0]);
  for (const label of ['AI プロバイダー', '認証方式', 'Discord Bot トークン', '成長機能の利用レベル']) {
    assert.equal(labels.filter(p => p.startsWith(label)).length, 1);
  }
  assert.equal(labels.filter(p => p.startsWith('保存前の操作')).length, 7);
  const env = resolveBotEnv(p.id, {}, root);
  assert.equal(env.AGENT_MODEL, 'gpt-6.3-astra');
  assert.equal(env.DISCORD_BOT_TOKEN, token);
  assert.equal(env.BOT_ADMIN_IDS, '123,456');
  assert.equal(env.GROWTH_ADMIN_IDS, env.BOT_ADMIN_IDS);
  assert.equal(env.GROWTH_MODEL, undefined);
  assert.equal(env.GROWTH_REFLECT_WITH_AI, '1');
  assert.equal(env.GROWTH_TRAINING_ENABLED, '0');
  assert.equal(env.RESPONSE_KEYWORDS, 'さくら');
  assert.equal(env.VOICE_ENABLED, '1');
  assert.deepEqual(readConversation(p.work).config, { language: 'auto', replyStyle: '簡潔', clarification: 'suggest' });
});

test('review cancellation discards all edits and :back replays only the answers before the edit', async t => {
  const { root, p } = fixture(t);
  const basicAnswers = ['y', '', '', '', token, '', '', '', '', '', '', ''];
  const before = fs.readdirSync(root);
  for (const cancel of ['', '4', ':cancel']) {
    await assert.rejects(saveWizard(input([...basicAnswers, '2', '3', '2', '3', 'git', 'n', cancel]), root, p.id));
    assert.deepEqual(fs.readdirSync(root), before);
  }
  await saveWizard(input([...basicAnswers, '2', '9', '2', '2', '6', '2', ':back', '3', '1']), root, p.id);
  const env = resolveBotEnv(p.id, {}, root);
  assert.equal(env.RESPONSE_MODE, 'all');
  assert.equal(env.RESPONSE_KEYWORDS, undefined);
  assert.equal(readConversation(p.work).config?.clarification, 'ask');
  const original = tree(p.work).digest;
  await assert.rejects(saveWizard(input(['8', 'style', '2', '2', '4', 'unused-token', '4']), root, p.id));
  assert.equal(tree(p.work).digest, original);
  assert.equal(resolveBotEnv(p.id, {}, root).DISCORD_BOT_TOKEN, token);
});

test('growth presets respect a Git opt-out unless the final selection requires a local history', async t => {
  const { root, p } = fixture(t);
  const answers = ['y', '', '', '', token, '', '', '', '', '', '', '2', '3', 'git', 'n', '2', '12', '5'];
  await saveWizard(input([...answers, '1']), root, p.id);
  const env = resolveBotEnv(p.id, {}, root);
  assert.equal(env.GROWTH_TRAINING_ENABLED, '1');
  assert.equal(env.GROWTH_SOURCE_ENABLED, '1');
  assert.equal(env.GROWTH_AUTO_APPLY, '0');
  assert.equal(env.GROWTH_PUSH, '0');
  assert.equal(await git(p.work, ['remote']), '');
  assert.ok((await git(p.work, ['ls-files'])).includes('knowledge/conversation.md'));
  await saveWizard(input([...answers, '2', '12', '2', '1']), root, 'local');
  const local = resolveBotEnv('local', {}, root);
  assert.equal(local.GROWTH_REFLECT_WITH_AI, '0');
  assert.equal(local.GROWTH_TRAINING_ENABLED, '0');
  assert.equal(local.GROWTH_SOURCE_ENABLED, '0');
  assert.equal(fs.existsSync(path.join(locations(root, 'local').work, '.git')), false);
});

test('editing individual growth settings never turns legacy inactive flags into opt-ins on Enter', async t => {
  const { root, p } = fixture(t);
  await saveWizard(choose({ 'Discord Bot': token, '成長機能の利用レベル': '2' }), root, p.id);
  const policyFile = path.join(p.state, 'policy.json');
  const policy = JSON.parse(read(policyFile));
  fs.writeFileSync(policyFile, JSON.stringify({ ...policy, GROWTH_REFLECT_WITH_AI: 'off', GROWTH_SOURCE_ENABLED: 'true' }));
  const io = choose({ '変更する項目': 'details', '詳細設定': 'growth' });
  const messages = t.mock.method(io, 'print');
  await saveWizard(io, root, p.id);
  const env = resolveBotEnv(p.id, {}, root);
  assert.equal(env.GROWTH_REFLECT_WITH_AI, '0');
  assert.equal(env.GROWTH_SOURCE_ENABLED, '0');
  assert.match(messages.mock.calls.map(c => c.arguments[0]).join('\n'), /振り返り　ローカル/);
});

test('numbered presets cover chat, tools, voice and growth without an AI connection', async t => {
  const { root, p } = fixture(t);
  const io = input([
    'y', '２', '1', '999', '2.5', '２', // Claude, CLI, invalid choices, sonnet
    token, '1', '2', '2', '2', // channel, polite, ask before answering
    '2', '2', '2', '6', // functions only, local PDD4, individual growth settings
    '', 'y', '1', '3', 'n', 'n', // chat with opus, no training or source changes
    '3', '1', '4', '3', '2', '2', '3', '3', '3', // high, Japanese, bullet points
    '3', '4', '2', '3', '5', 'n', // approve reads, skip Git
    '3', '7', '2', '2', '3', '', '', '', '', '1',
  ]);
  const log = t.mock.method(io, 'print');
  const prompts = t.mock.method(io, 'read');
  await saveWizard(io, root, p.id);
  const output = log.mock.calls.map(c => c.arguments[0]).join('\n');
  const questions = prompts.mock.calls.map(c => c.arguments[0]).join('\n');
  assert.match(questions, /ローカル音声合成モデル.*1\) PDD2.*2\) PDD4/s);
  assert.match(output, /npm run voice:setup -- --model pdd4/);
  assert.match(questions, /2\) sonnet/);
  assert.match(questions, /3\) opus/);
  assert.equal(output.match(/一覧の番号/g)?.length, 2);
  assert.match(output, /成長、好奇心/);
  assert.match(output, /会話　日本語 \/ 箇条書き/);
  assert.match(output, /振り返り　通常会話の接続先 \/ モデル opus/);
  const env = resolveBotEnv(p.id, {}, root);
  assert.equal(env.AGENT_PROVIDER, 'claude');
  assert.equal(env.AGENT_MODEL, 'sonnet');
  assert.equal(env.AGENT_REASONING_EFFORT, 'high');
  assert.equal(env.SESSION_SCOPE, 'channel');
  assert.equal(env.ENABLE_FUNCTION_TOOLS, '1');
  assert.equal(env.ENABLE_SCHEDULE_TOOLS, '0');
  assert.equal(env.PERMISSION_AUTO_APPROVE, 'read');
  assert.equal(env.VOICE_ENABLED, '1');
  assert.equal(env.VOICE_API_BASE_URL, undefined);
  assert.equal(env.VOICE_LOCAL_MODEL, 'pdd4');
  assert.equal(env.GROWTH_ADMIN_IDS, '123');
  assert.equal(env.GROWTH_MODEL, 'opus');
  assert.equal(env.GROWTH_CRON, '0 6 * * *');
  assert.equal(env.GROWTH_TIMEZONE, 'UTC');
  assert.equal(env.GROWTH_OBJECTIVES, '説明をわかりやすく');
  assert.equal(env.GROWTH_MAX_EXPERIMENTS, '6');
  assert.equal(env.GROWTH_MAX_COMMITS_PER_DAY, '3');
  assert.equal(env.GROWTH_MAX_RUNTIME_MINUTES, '30');
  assert.equal(env.GROWTH_MAX_RETRIES, '2');
  assert.match(read(path.join(p.work, 'personality.md')), /丁寧で落ち着いた/);
  assert.deepEqual(readConversation(p.work).config, { language: 'ja', replyStyle: '箇条書き', clarification: 'ask' });
  assert.equal(fs.existsSync(path.join(p.work, '.git')), false);
});

test('setup can edit one section, go back from custom entry and keep unrelated files byte-for-byte', async t => {
  const { root, p } = fixture(t);
  await saveWizard(choose({ 'AI プロバイダー': 'copilot', 'Discord Bot': token }, ['3', 'git', 'n']), root, p.id);
  const envFile = path.join(p.state, '.env');
  const policyFile = path.join(p.state, 'policy.json');
  fs.appendFileSync(envFile, '# keep this comment\n');
  const envBefore = read(envFile);
  const policy = { ...JSON.parse(read(policyFile)), CODEX_MODELS: 'custom/A,custom/B' };
  fs.writeFileSync(policyFile, JSON.stringify(policy));
  await saveWizard(input(['4', '3', '2', '1']), root, p.id);
  const personality = path.join(p.work, 'personality.md');
  assert.match(read(personality), /明るく元気/);
  await saveWizard(input(['4', '2', '', '1']), root, p.id);
  assert.equal(read(personality), read(path.join(p.template, 'personality.md')));
  assert.equal(read(policyFile), JSON.stringify(policy));
  assert.equal(read(envFile), envBefore);
  const chatFile = path.join(p.work, 'config.json');
  fs.appendFileSync(chatFile, '\n');
  const chatBefore = read(chatFile);
  // Select AI only, switch to Codex, then back out of manual model entry.
  await saveWizard(input(['2', '1', '1', '4', ':back', '3', '1']), root, p.id);
  const current = () => resolveBotEnv(p.id, {}, root);
  assert.equal(current().AGENT_PROVIDER, 'codex');
  assert.equal(current().AGENT_MODEL, 'custom/B');
  await saveWizard(input(['2', '', '', '4', '1234', '1']), root, p.id);
  assert.equal(current().AGENT_MODEL, '1234');
  await saveWizard(input(['2', '', '', '', '1']), root, p.id);
  assert.equal(current().AGENT_MODEL, '1234');
  await saveWizard(input(['2', '', '', ':clear', '1']), root, p.id);
  assert.equal(current().AGENT_MODEL, '');
  assert.equal(read(envFile), envBefore);
  assert.equal(read(chatFile), chatBefore);
  assert.equal(fs.existsSync(path.join(p.work, '.git')), false);
  await saveWizard(input(['8', 'git', '', '1']), root, p.id);
  assert.equal(fs.existsSync(path.join(p.work, '.git')), false);
  await saveWizard(input(['8', 'git', 'y', '1']), root, p.id);
  assert.equal(await git(p.work, ['ls-files']), '');
});

test('setup preserves channel and global scopes unless the operator changes them', async t => {
  const { root, p } = fixture(t);
  const scope = () => resolveBotEnv(p.id, {}, root).SESSION_SCOPE;
  await saveWizard(choose({ 'Discord Bot': token, '会話履歴の共有範囲': 'channel' }), root, p.id);
  assert.equal(scope(), 'channel');
  await saveWizard(choose({}), root, p.id);
  assert.equal(scope(), 'channel');
  await saveWizard(choose({ '会話履歴の共有範囲': 'global' }), root, p.id);
  assert.equal(scope(), 'global');
  await saveWizard(choose({}), root, p.id);
  assert.equal(scope(), 'global');
  await saveWizard(choose({ '会話履歴の共有範囲': 'server' }), root, p.id);
  assert.equal(scope(), 'server');
});

test('setup rejects stale answers after a concurrent change, including repairs and going back', async t => {
  const { root, p } = fixture(t);
  await saveWizard(choose({ 'Discord Bot': token }, ['3', 'language', 'ja']), root, p.id);
  const settings = path.join(p.work, 'config.json');
  const personality = path.join(p.work, 'personality.md');
  const policy = path.join(p.state, 'policy.json');
  const credentials = path.join(p.state, '.env');
  for (const [file, replacement, back] of [
    [credentials, 'DISCORD_BOT_TOKEN=rotated\n', false],
    [policy, '{"AGENT_PROVIDER":"codex"}', false],
    [settings, '{"language":"ja","replyStyle":"updated"}', false],
    [personality, 'edited during setup', true],
    [personality, undefined, false],
    [personality, 'created during repair', false],
  ] as const) {
    const io = choose({ ...manual('性格と話し方', 'proposed') }, ['3', 'language', 'en']);
    let changed = false;
    const concurrent = { ...io, read: async (prompt: string, hidden?: boolean) => {
      if (!changed && prompt.startsWith('保存前の操作')) {
        changed = true;
        if (replacement === undefined) fs.unlinkSync(file);
        else fs.writeFileSync(file, replacement);
        if (back) return ':back';
      }
      return io.read(prompt, hidden);
    } };
    await assert.rejects(saveWizard(concurrent, root, p.id), /対話中.*変更/);
    assert.equal(fs.existsSync(file) ? read(file) : undefined, replacement);
    assert.equal(JSON.parse(read(settings)).language, 'ja');
    assert.equal(read(credentials), 'DISCORD_BOT_TOKEN=rotated\n');
    assert.equal(fs.existsSync(p.backups), false);
  }
});

test('doctor reports the same oversized conversation files that runtime skips, without their contents', async t => {
  const { root, p } = fixture(t);
  await saveWizard(choose({ 'Discord Bot': token }), root, p.id);
  const oversized = 'SAMPLE-token' + '文'.repeat(5600);
  const names = ['AGENTS.md', 'prompts/chat.md', 'personality.md'];
  for (const name of names) fs.writeFileSync(path.join(p.work, name), oversized);
  fs.writeFileSync(path.join(p.work, 'config.json'), JSON.stringify({ language: 'ja', replyStyle: 'old-style' }) + ' '.repeat(16384));
  const lines: string[] = [];
  assert.equal(await doctor({ ...input(), print: text => lines.push(text) }, root, p.id), false);
  for (const name of [...names, 'config.json']) {
    assert.ok(lines.some(line => line.includes(name) && line.includes('16 KiB')), name);
  }
  assert.doesNotMatch(lines.join('\n'), /SAMPLE-token|old-style/);
  assert.doesNotMatch(chatInstructions(p.work), /SAMPLE-token|old-style/);
  await saveWizard(choose({ ...manual('性格と話し方', '新しい口調') }), root, p.id);
  assert.equal(read(path.join(p.work, 'personality.md')), '新しい口調\n');
  assert.equal(read(path.join(p.work, 'AGENTS.md')), oversized);
  assert.equal(read(path.join(p.work, 'prompts/chat.md')), oversized);
});

test('setup repairs invalid chat settings on save, preserves valid fields and stores the original outside the workspace', async t => {
  const { root, p } = fixture(t);
  await saveWizard(choose({ 'Discord Bot': token }), root, p.id);
  const file = path.join(p.work, 'config.json');
  const personality = path.join(p.work, 'personality.md');
  const original = JSON.stringify({ language: 'ja', replyStyle: 'SAMPLE-token', clarification: 'invalid' });
  fs.writeFileSync(file, original);
  fs.unlinkSync(personality);
  const lines: string[] = [];
  await doctor({ ...input(), print: text => lines.push(text) }, root, p.id);
  assert.match(lines.join('\n'), /config\.json.*clarification.*setup/);
  assert.match(lines.join('\n'), /personality\.md.*setup/);
  assert.doesNotMatch(lines.join('\n'), /SAMPLE-token/);
  await assert.rejects(saveWizard(input([':cancel']), root, p.id));
  assert.equal(read(file), original);
  assert.equal(fs.existsSync(p.backups), false);
  await saveWizard(choose({ '不明点への対応': 'suggest' }), root, p.id);
  assert.deepEqual(JSON.parse(read(file)), { language: 'ja', replyStyle: 'SAMPLE-token', clarification: 'suggest' });
  assert.equal(read(personality), read(path.join(p.template, 'personality.md')));
  const [recovery] = fs.readdirSync(p.backups);
  assert.match(recovery, /^repair-/);
  assert.equal(read(path.join(p.backups, recovery, 'config.json')), original);
  assert.deepEqual(readConversation(p.work).issues, []);
  fs.writeFileSync(file, '{bad JSON');
  await saveWizard(choose({}, ['3', 'language', 'ja']), root, p.id);
  assert.equal(JSON.parse(read(file)).language, 'ja');
});

test('setup never follows or replaces unsafe required or optional conversation files', async t => {
  const { root, p } = fixture(t);
  await saveWizard(choose({ 'Discord Bot': token }), root, p.id);
  const external = path.join(root, 'secret');
  const config = path.join(p.work, 'config.json');
  const optional = path.join(p.work, 'prompts/chat.md');
  fs.writeFileSync(external, 'SAMPLE-token');
  fs.symlinkSync(external, optional);
  await saveWizard(choose({}), root, p.id);
  assert.equal(fs.readlinkSync(optional), external);
  fs.unlinkSync(config);
  fs.linkSync(external, config);
  await assert.rejects(saveWizard(choose({}), root, p.id), /config\.json.*リンク/);
  assert.equal(fs.statSync(config).nlink, 2);
  assert.equal(fs.readFileSync(external, 'utf8'), 'SAMPLE-token');
});

test('setup and doctor count eligible sources separately from local changes without disclosing or adding them', async t => {
  const { root, p } = fixture(t);
  await saveWizard(choose({ 'Discord Bot': token }, ['3', 'git', 'n']), root, p.id);
  const out: string[] = [];
  const io = { ...choose({ '変更する項目': 'growth', '成長機能の利用レベル': 'source' }), print: (line: string) => out.push(line) };
  fs.writeFileSync(path.join(p.work, 'private-notes.md'), 'private@example.org');
  await saveWizard(io, root, p.id);
  const all = tree(p.template).files.length + 1;
  assert.ok(out.join('\n').includes('自己改修の対象 0件・未追跡 ' + all + '件・追跡中の未コミット 0件'));
  assert.match(out.join('\n'), /git status --short/);
  assert.equal(await git(p.work, ['ls-files']), '');
  await git(p.work, ['add', '--', 'AGENTS.md', 'config.json', 'private-notes.md']);
  await git(p.work, ['commit', '-qm', 'Record synthetic files']);
  fs.appendFileSync(path.join(p.work, 'AGENTS.md'), '\nPrivate edit\n');
  await doctor(io, root, p.id);
  const summary = '自己改修の対象 2件・未追跡 ' + (all - 3) + '件・追跡中の未コミット 1件';
  assert.ok(out.join('\n').includes(summary));
  const env = { AGENT_NAME: p.id, WORKSPACE_DIR: p.work };
  const report = await workspaceSummary(env);
  assert.ok(report.summary.startsWith(summary));
  assert.doesNotMatch(out.join('\n'), /private-notes|private@example.org|Private edit|SAMPLE-token/);
});

test('setup adds only newly enabled templates and preserves user edits and deletions', async t => {
  const { root, p } = fixture(t);
  await saveWizard(choose({ 'Discord Bot': token, '管理ツール': 'functions' }, ['3', 'git', 'n']), root, p.id);
  assert.deepEqual(tree(p.work).files.sort(), baseFiles);
  assert.equal(fs.existsSync(path.join(p.work, 'prompts/schedules')), false);
  fs.mkdirSync(path.join(p.work, 'growth'));
  const keywords = path.join(p.work, 'growth/keywords.json');
  const custom = '{"rain":["雨具"]}';
  fs.writeFileSync(keywords, custom);
  await saveWizard(choose({ '管理ツール': 'both', '成長機能の利用レベル': 'custom', '好奇心': 'n' }), root, p.id);
  const daily = path.join(p.work, 'prompts/schedules/daily.md');
  assert.equal(read(daily), read(path.join(p.template, 'prompts/schedules/daily.md')));
  assert.equal(read(keywords), custom);
  assert.ok(fs.existsSync(path.join(p.work, 'growth/procedures.json')));
  assert.equal(fs.existsSync(path.join(p.work, 'growth/interests.json')), false);
  assert.equal(fs.existsSync(path.join(p.work, 'knowledge')), false);
  fs.unlinkSync(daily);
  await saveWizard(choose({ '成長機能の利用レベル': 'custom', '好奇心': 'y' }), root, p.id);
  assert.ok(fs.existsSync(path.join(p.work, 'growth/interests.json')));
  assert.equal(fs.existsSync(daily), false);
  await saveWizard(choose({ '成長機能の利用レベル': 'off' }), root, p.id);
  assert.equal(read(keywords), custom);
});

test('speech settings bind the hidden key to the remote endpoint and keep doctor offline', async t => {
  const { root, p, network } = fixture(t);
  const current = () => resolveBotEnv(p.id, {}, root);
  const advanced = { '変更する項目': 'voice' };
  const io = input([
    'y', ...basic.slice(0, 11), 'api', 'https://voice.invalid/wrong',
    'https://voice.invalid/v1/', apiKey, 'voice1', '', '1',
  ]);
  const output = t.mock.method(io, 'print');
  await saveWizard(io, root, p.id);
  const summary = output.mock.calls.map(call => call.arguments[0]).join('\n');
  assert.match(summary, /ボイスチャット（外部音声合成）/);
  assert.match(summary, /npm run voice:setup -- --asr-only/);
  assert.equal(current().VOICE_API_BASE_URL, 'https://voice.invalid/v1');
  assert.equal(current().VOICE_API_KEY, apiKey);
  assert.doesNotMatch(read(path.join(p.state, 'policy.json')), /private-test-key/);
  await saveWizard(choose(advanced), root, p.id);
  assert.equal(current().VOICE_API_KEY, apiKey);
  assert.equal(current().VOICE_API_VOICE, 'voice1');
  for (const voice of ['voice2', 'voice3']) {
    await saveWizard(choose({ ...advanced, '音声合成 API の声': voice }), root, p.id);
    assert.equal(current().VOICE_API_VOICE, voice);
    assert.equal(current().VOICE_API_BASE_URL, 'https://voice.invalid/v1');
    assert.equal(current().VOICE_API_KEY, apiKey);
  }
  network.mock.resetCalls();
  const lines: string[] = [];
  await doctor({ ...input(), print: text => lines.push(text) }, root, p.id);
  assert.equal(network.mock.callCount(), 0);
  assert.match(lines.join('\n'), /音声合成 API .*未確認.*voice:check -- sakura/);
  assert.doesNotMatch(lines.join('\n'), /private-test-key|voice\.invalid/);
  await saveWizard(choose({ ...advanced, '音声合成 API のベース URL': 'https://other.invalid/v1' }), root, p.id);
  assert.equal(current().VOICE_API_KEY, undefined);
  assert.equal(current().VOICE_API_VOICE, 'custom');
  await saveWizard(choose({ ...advanced, '音声合成 API キー': apiKey }), root, p.id);
  assert.equal(current().VOICE_API_KEY, apiKey);
  await saveWizard(choose({ ...advanced, 'ボイスチャット': 'local' }), root, p.id);
  assert.equal(current().VOICE_ENABLED, '1');
  assert.equal(current().VOICE_API_BASE_URL, undefined);
  assert.equal(current().VOICE_API_KEY, undefined);
  assert.equal(current().VOICE_API_VOICE, undefined);
  assert.equal(current().VOICE_LOCAL_MODEL, 'pdd2');
  await saveWizard(choose({ ...advanced, 'ローカル音声合成モデル': 'pdd4' }), root, p.id);
  await saveWizard(choose(advanced), root, p.id);
  assert.equal(current().VOICE_LOCAL_MODEL, 'pdd4');
  await saveWizard(choose({ ...advanced, 'ローカル音声合成モデル': 'pdd2' }), root, p.id);
  assert.equal(current().VOICE_LOCAL_MODEL, 'pdd2');
});

test('setup binds the Growth API key and model to the selected endpoint and forgets both on return to chat or local', async t => {
  const { root, p } = fixture(t);
  const current = () => resolveBotEnv(p.id, {}, root);
  const custom = {
    '成長機能の利用レベル': 'custom', '振り返り用 AI': 'custom', '振り返り先 URL': 'https://a.invalid/v1/chat/completions',
    ...manual('専用モデル名', 'growth-only'), '専用 API キー': apiKey,
  };
  await saveWizard(choose({ 'Discord Bot': token, ...manual('モデル名', 'chat-only'), ...custom }), root, p.id);
  await saveWizard(choose({}), root, p.id);
  assert.equal(current().GROWTH_API_KEY, apiKey);
  assert.equal(current().GROWTH_MODEL, 'growth-only');

  await saveWizard(choose({ '成長機能の利用レベル': 'custom', '振り返り先 URL': 'https://b.invalid/v1/chat/completions', ...manual('専用モデル名', 'new') }), root, p.id);
  assert.equal(current().GROWTH_API_KEY, undefined);
  assert.equal(current().GROWTH_MODEL, 'new');
  for (const mode of ['chat', 'local']) {
    await saveWizard(choose(custom), root, p.id);
    await saveWizard(choose({ '成長機能の利用レベル': 'custom', '振り返り用 AI': mode }), root, p.id);
    const env = current();
    assert.equal(env.GROWTH_CHAT_URL, undefined);
    assert.equal(env.GROWTH_API_KEY, undefined);
    assert.equal(env.GROWTH_MODEL || '', '');
    assert.equal(env.AGENT_MODEL, 'chat-only');
    assert.equal(env.DISCORD_BOT_TOKEN, token);
  }
});

test('BYOK endpoint and API type changes clear saved keys, provider switches clear the chat model', async t => {
  const { root, p } = fixture(t);
  const current = () => resolveBotEnv(p.id, {}, root);
  await saveWizard(choose({
    'AI プロバイダー': '4', '認証方式': 'byok', '接続先 URL': 'https://first.invalid', 'API キー': apiKey,
    ...manual('モデル名', 'custom'), 'Discord Bot': token,
  }), root, p.id);
  await saveWizard(choose({}), root, p.id);
  assert.equal(current().AGENT_PROVIDER, 'copilot');
  assert.equal(current().COPILOT_PROVIDER_API_KEY, apiKey);
  for (const fields of [{ '接続先 URL': 'https://second.invalid' }, { 'API 形式': 'azure' }]) {
    await saveWizard(choose({ ...fields, ...manual('モデル名', 'next') }), root, p.id);
    assert.equal(current().COPILOT_PROVIDER_API_KEY, undefined);
    await saveWizard(choose({ 'API キー': apiKey }), root, p.id);
    assert.equal(current().COPILOT_PROVIDER_API_KEY, apiKey);
  }
  await saveWizard(choose({ '認証方式': 'cli' }), root, p.id);
  assert.equal(current().AGENT_MODEL, '');
  assert.equal(current().COPILOT_PROVIDER_API_KEY, undefined);
  await saveWizard(choose({ ...manual('モデル名', 'copilot-only') }), root, p.id);
  await saveWizard(choose({ 'AI プロバイダー': 'claude' }), root, p.id);
  assert.equal(current().AGENT_MODEL, '');
});

test('changing an ACP executable or arguments clears all credentials projected into that CLI', async t => {
  const { root, p } = fixture(t);
  await saveWizard(choose({
    'AI プロバイダー': 'acp', 'ACP CLI': 'first', 'CLI に渡す': apiKey,
    ...manual('モデル名', 'custom'), 'Discord Bot': token,
  }), root, p.id);
  for (const fields of [{ 'ACP CLI': 'second' }, { '起動引数': '--acp --another' }]) {
    fs.appendFileSync(path.join(p.state, '.env'), 'ACP_ENV_PROXY_SECRET=another-secret\n');
    await saveWizard(choose({}), root, p.id);
    assert.equal(resolveBotEnv(p.id, {}, root).ACP_ENV_API_KEY, apiKey);
    await saveWizard(choose(fields), root, p.id);
    const env = resolveBotEnv(p.id, {}, root);
    assert.equal(env.ACP_ENV_API_KEY, undefined);
    assert.equal(env.ACP_ENV_PROXY_SECRET, undefined);
    assert.equal(env.AGENT_MODEL, '');
    assert.equal(env.DISCORD_BOT_TOKEN, token);
    await saveWizard(choose({ 'CLI に渡す': apiKey }), root, p.id);
  }
});

test('a freshly initialized workspace can submit a chat preference for review without exposing operator settings', async t => {
  const { root, p } = fixture(t);
  await saveWizard(input(['y', ...basic]), root, p.id);
  const env = resolveBotEnv(p.id,{},root);
  const { evolveSource } = await import('../src/growth/source.js');
  const metrics = {requests: 1, down: 0, corrections: 0, failures: 0};
  const git = (...args: string[]) => execFileSync('git',args,{cwd:p.work,encoding:'utf8'}).trim();
  const original = git('rev-parse','main');
  assert.equal(git('rev-parse','growth/sakura'),original);
  await evolveSource(env,metrics,{plan: async sources => {
    assert.deepEqual(Object.keys(sources).sort(), scheduledFiles);
    assert.doesNotMatch(JSON.stringify(sources),/SAMPLE-token|private-test-key|\b123\b/);
    return {file:'config.json',find:'簡潔',replace:'箇条書き'};
  }});
  assert.equal(git('rev-parse','main'),original);
  assert.equal(git('status','--porcelain'),'');
  assert.equal(JSON.parse(git('show','growth/sakura:config.json')).replyStyle,'箇条書き');
  assert.equal(JSON.parse(read(path.join(p.work,'config.json'))).replyStyle,'簡潔');
});
