import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { APIRequest, AutocompleteInteraction, ChatInputCommandInteraction, Message, RateLimitData, ResponseLike } from 'discord.js';
import { InteractionContextType, MessageFlags, REST, RESTEvents, Routes } from 'discord.js';
import type { SessionScope } from '../src/core/bot.js';
import { PromptLoader } from '../src/core/prompts.js';
import { RequestCounter } from '../src/core/counter.js';
import { DiscordBot } from '../src/discord/bot.js';
import { allowed, complete, definitions, dispatch } from '../src/discord/commands/index.js';
import type { Commands } from '../src/discord/commands/types.js';
import { choices, run as restart } from '../src/discord/commands/restart.js';
import { SWITCH_EXIT } from '../src/cli/supervisor.js';
import { receive, textWatch, type MessageContext } from '../src/discord/messages.js';
import { ResponseFilter } from '../src/discord/response_filter.js';
import { GrowthChannels } from '../src/growth/store.js';

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-commands-'));
  const old = process.env;
  process.env = {...old, ENABLE_FUNCTION_TOOLS: '1', ENABLE_SCHEDULE_TOOLS: '1',
    BOT_ADMIN_IDS: '123, 456', RESPONSE_MODE: 'all', KAEDE_BOT_LIST: '["default","bot"]' };
  t.after(() => {
    process.env = old;
    fs.rmSync(dir, {recursive:true, force:true});
  });
  return dir;
}

test('restart waits for cleanup and persists sends completed after the command', async t => {
  const root = fixture(t);
  delete process.env.pm_id;
  Object.assign(process.env, {
    WORKSPACE_DIR: path.join(root, 'work'), CONFIG_DIR: path.join(root, 'state'), TEMPORARY_DIR: path.join(root, 'tmp'),
  });
  const bot = new DiscordBot();
  const ctx = bot['commands']();
  const exits: number[] = [];
  t.mock.method(process, 'exit', (code: number) => exits.push(code));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const meter = ctx.counter.startRequest('mock', 1);
  ctx.counter.flush();
  await restart(ctx, {
    options: { getString: () => null }, async deferReply() {}, async editReply() {},
  } as unknown as ChatInputCommandInteraction);
  t.mock.timers.tick(500);
  meter.sentMessages();
  t.mock.timers.tick(500);
  assert.deepEqual(exits, []);
  await bot.shutdown();
  assert.deepEqual(exits, [0]);
  assert.equal(new RequestCounter(process.env.CONFIG_DIR!).getLogs()[0].sent, 1);
  const switching = new DiscordBot();
  await Promise.all([switching.shutdownAndExit(SWITCH_EXIT), switching.shutdownAndExit()]);
  t.mock.timers.tick(8000);
  assert.deepEqual(exits, [0, SWITCH_EXIT]);
});

test('missing commands register individually and a restart updates the list without clearing it', async t => {
  const root = fixture(t);
  Object.assign(process.env, {
    WORKSPACE_DIR: path.join(root, 'work'), CONFIG_DIR: path.join(root, 'state'), TEMPORARY_DIR: path.join(root, 'tmp'),
    DISCORD_BOT_TOKEN: 'mock', AGENT_PROVIDER: 'copilot',
  });
  const installed: { name: string; type: number }[] = [];
  const get = t.mock.method(REST.prototype, 'get', async () => [...installed]);
  const post = t.mock.method(REST.prototype, 'post', async (...[_route, request]: Parameters<REST['post']>) => {
    const { name } = request!.body as { name: string };
    installed.push({ name, type: 1 });
  });
  const put = t.mock.method(REST.prototype, 'put', async () => []);
  const bot = new DiscordBot();
  Object.defineProperty(bot.discord, 'user', { value: { id: '123' }, writable: true });
  const expected = (await definitions(bot['commands']())).map(c => c.name);
  await bot['registerSlashCommands']();
  assert.deepEqual(installed.map(c => c.name), expected);
  assert.equal(put.mock.callCount(), 0);
  installed.pop();
  await bot['registerSlashCommands']();
  await bot.shutdown();
  assert.equal(post.mock.callCount(), expected.length + 1);
  assert.deepEqual(installed.map(c => c.name), expected);
  assert.equal(put.mock.callCount(), 1);
  const [route, request] = put.mock.calls[0].arguments;
  assert.equal(route, Routes.applicationCommands('123'));
  assert.ok(Array.isArray(request?.body) && request.body.length > 0);

  // Discord can report a short route cooldown and a much longer creation limit.
  const rest = get.mock.calls[0].this as REST;
  const wait = rest.options.rejectOnRateLimit;
  assert.ok(typeof wait === 'function');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const limited = { status: 429, json: async () => ({ code: 30034, retry_after: 410 }) } as ResponseLike;
  await rest.emit(RESTEvents.Response, {} as APIRequest, limited);
  let done = false;
  const pending = Promise.resolve(wait({ retryAfter: 4_000, timeToReset: 4_000, sublimitTimeout: 0, global: false } as RateLimitData))
    .then(rejected => { done = true; return rejected; });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(4_000);
  await Promise.resolve();
  assert.equal(done, false);
  t.mock.timers.tick(406_000);
  assert.equal(await pending, false);
});

test('Discord command catalog keeps built-ins, provider options and automatic GROWTH reserved', async t => {
  const dir = fixture(t);
  const commands = path.join(dir, 'prompts', 'commands');
  fs.mkdirSync(commands,{recursive:true});
  for (const name of ['summary','growth','function','restart','scope','schedule','Bad Name']) {
    fs.writeFileSync(path.join(commands, name + '.prompt.md'), 'test');
  }
  const ctx = { promptLoader: new PromptLoader(dir), learning:true } as Commands;
  const items = await definitions(ctx);
  assert.deepEqual(items.map(x => x.name), ['clear','scope','watch','stats','context','model','restart','schedule','function','growth','summary']);
  const subcommands = (name:string) => items.find(x => x.name === name)?.options?.map(o => o.name);
  assert.deepEqual(subcommands('scope'), ['mode']);
  const scope = items.find(x => x.name === 'scope')!;
  assert.deepEqual(scope.contexts, [InteractionContextType.Guild]);
  const mode = scope.options![0];
  assert.ok(!mode.required && 'choices' in mode);
  assert.deepEqual(mode.choices?.map(c => c.value), ['server', 'channel', 'global', 'default']);
  assert.match(items.find(x => x.name === 'clear')!.description, /global.*全サーバー.*共有履歴/);
  assert.deepEqual(subcommands('growth'), ['status','run','rollback',
    'compare','memory','recover','monthly','dashboard','progress','pause','resume','doctor','forget']);
  const memory = items.find(x => x.name === 'growth')!.options!.find(o => o.name === 'memory')!;
  assert.ok('options' in memory);
  const options = memory.options!;
  const action = options.find(o => o.name === 'action')!;
  const page = options.find(o => o.name === 'page')!;
  assert.ok('choices' in action);
  assert.deepEqual(action.choices?.map(c => c.value), ['list','archive','restore']);
  assert.equal('max_value' in page && page.max_value != null, false);
  assert.deepEqual(subcommands('model'), ['get','list','set']);
  const set = items.find(x => x.name === 'model')!.options!.find(o => o.name === 'set')!;
  assert.ok('options' in set);
  const [model, effort] = set.options!;
  assert.equal(model.name, 'model_id');
  assert.ok(!model.required && 'autocomplete' in model && model.autocomplete);
  assert.equal(effort.name, 'effort');
  assert.ok(!effort.required && 'choices' in effort);
  assert.deepEqual(effort.choices?.map(c => c.value), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(subcommands('function'), ['list','info','delete']);
  assert.deepEqual(subcommands('schedule'), ['add','list','remove']);
  assert.deepEqual(subcommands('restart'), ['env']);
  assert.deepEqual(subcommands('watch'), ['all','mention','off','reset','keyword']);
  process.env.ENABLE_SCHEDULE_TOOLS = process.env.ENABLE_FUNCTION_TOOLS = '0';
  ctx.learning = false;
  assert.deepEqual((await definitions(ctx)).map(x => x.name), ['clear','scope','watch','stats','context','model','restart','summary']);
});

test('scope shows the effective setting privately and only bot admins can change it in a guild', async t => {
  fixture(t);
  let current: SessionScope = 'channel';
  const setSessionScope = t.mock.fn((_guildId: string, mode: SessionScope | undefined) => {
    current = mode ?? 'channel';
  });
  const ctx = { sessionScope: () => current, setSessionScope } as unknown as Commands;
  async function scope(id: string, mode: string | null = null, guildId: string | null = '101') {
    let reply = '';
    await dispatch(ctx, {
      commandName: 'scope', user: { id }, guildId, memberPermissions: { has: () => true },
      options: { getString(name: string) { assert.equal(name, 'mode'); return mode; } },
      async deferReply({ flags }: { flags: number }) { assert.equal(flags, MessageFlags.Ephemeral); },
      async editReply(text: string | { content: string }) { reply = typeof text === 'string' ? text : text.content; },
    } as unknown as ChatInputCommandInteraction);
    return reply;
  }
  assert.match(await scope('999'), /チャンネル・スレッドごと/);
  assert.match(await scope('123', null, null), /サーバー内/);
  assert.match(await scope('123', 'server', null), /サーバー内/);
  assert.match(await scope('456', 'invalid'), /選んでください/);
  for (const mode of ['server', 'channel', 'global', 'default']) assert.match(await scope('999', mode), /Bot 管理者/);
  assert.equal(setSessionScope.mock.callCount(), 0);
  assert.match(await scope('456', 'server'), /サーバー全体/);
  const status = await scope('999');
  assert.match(status, /非公開チャンネル.*音声/);
  assert.match(status, /履歴は移動しません.*再開/);
  const global = await scope('456', 'global');
  assert.match(global, /この Bot で global を使うサーバー同士.*DM は共有しません/);
  assert.match(global, /非公開チャンネルや通話.*別のサーバー.*音声/);
  assert.match(global, /全参加サーバー.*\/clear.*共有履歴.*\/model set.*モデル設定/);
  assert.equal(await scope('999'), global);
  assert.match(await scope('456', 'default'), /既定の設定に戻しました。\n現在はチャンネル/);
  assert.match(await scope('123', 'channel'), /チャンネル・スレッドごと/);
  delete process.env.BOT_ADMIN_IDS;
  assert.match(await scope('123', 'server'), /Bot 管理者/);
  assert.match(await scope('123', 'global'), /Bot 管理者/);
  assert.deepEqual(setSessionScope.mock.calls.map(call => call.arguments), [
    ['101', 'server'], ['101', 'global'], ['101', undefined], ['101', 'channel'],
  ]);
  process.env.BOT_ADMIN_IDS = '123';
  setSessionScope.mock.mockImplementation(() => { throw new Error('private path'); });
  const failure = await scope('123', 'global');
  assert.match(failure, /保存できませんでした.*session-scopes\.json/);
  assert.doesNotMatch(failure, /private path|現在は/);
  assert.match(await scope('999'), /チャンネル・スレッドごと/);
});

test('admin authorization is enforced before execution and autocomplete even with old registrations', async t => {
  fixture(t);
  function interaction(commandName: string, id: string) {
    return {commandName, user:{id}, memberPermissions:{has:()=>true}} as unknown as ChatInputCommandInteraction;
  }
  assert.deepEqual(choices(),['default','bot']);
  for (const name of ['restart','schedule','function','watch']) {
    assert.equal(allowed(interaction(name,'100')),false);
    assert.equal(allowed(interaction(name,'456')),true);
    let replies = 0;
    const ctx = {} as Commands;
    await dispatch(ctx, Object.assign(interaction(name,'100'), {reply:async ()=>{replies++;}}));
    assert.equal(replies,1);
    let options: unknown;
    await complete(ctx, {...interaction(name,'100'),respond:async (x:unknown)=>{options=x;}} as unknown as AutocompleteInteraction);
    assert.deepEqual(options,[]);
  }
  delete process.env.BOT_ADMIN_IDS;
  assert.ok(allowed(interaction('watch','100')));
  assert.equal(allowed(interaction('restart','100')),false);
});

test('session changes respect the actual scope and show it privately, including after membership changes', async t => {
  fixture(t);
  const exercise = async (scope: ReturnType<Commands['sessionScope']>, id: string, manage: boolean, expected: boolean) => {
    let active: ReturnType<Commands['sessionScope']> = 'personal';
    const seen: string[] = [];
    const ctx = {
      sessionScope: () => active,
      clear: async () => { seen.push('clear'); },
      agent: async () => ({ setModel: async (model: string) => { seen.push(model); } }),
      models: async () => ({ models: [{ id: 'new', autocompleteLabel: 'new' }] }),
    } as unknown as Commands;
    const target = {
      personal: /個人セッション/, channel: /チャンネルの共有/, server: /サーバー全体の共有/,
      global: /この Bot で global を使う全サーバーの共有セッション/,
    }[scope];
    for (const commandName of ['clear', 'model']) {
      active = 'personal';
      let result = '';
      const i = {
        commandName, user: { id }, memberPermissions: { has: () => manage },
        options: { getSubcommand: () => 'set', getString: (name: string) => name === 'model_id' ? 'new' : '', getFocused: () => '' },
        async deferReply({ flags }: { flags: number }) {
          assert.equal(flags, MessageFlags.Ephemeral);
          active = scope;
        },
        async editReply(text: string | { content: string }) { result = typeof text === 'string' ? text : text.content; },
      };
      await dispatch(ctx, i as unknown as ChatInputCommandInteraction);
      assert.match(result, target);
      assert.equal(result.includes('権限が必要'), !expected);
      if (scope === 'global') {
        if (!expected) assert.match(result, /Bot 管理者/);
        else assert.match(result, commandName === 'clear' ? /会話履歴をリセットしました/ : /モデルを .* に変更しました/);
      }
      if (commandName === 'model') {
        let options: unknown;
        await complete(ctx, { ...i, respond: async (choices: unknown) => { options = choices; } } as unknown as AutocompleteInteraction);
        assert.deepEqual(options, expected ? [{ name: 'new', value: 'new' }] : []);
      }
    }
    assert.deepEqual(seen, expected ? ['clear', 'new'] : []);
  };
  await exercise('personal', '999', false, true);
  for (const scope of ['channel', 'server', 'global'] as const) {
    await exercise(scope, '123', false, true);
    await exercise(scope, '999', true, false);
  }
  delete process.env.BOT_ADMIN_IDS;
  await exercise('server', '999', true, false);
  await exercise('global', '999', true, false);
  await exercise('channel', '999', true, true);
  await exercise('channel', '999', false, false);
});

test('model get uses the session override or the supported bot default for each provider', async t => {
  fixture(t);
  const agent = { model: 'selected', reasoningEffort: '' };
  async function get(providerType: string) {
    const ctx = { agent: async () => agent, providerType } as unknown as Commands;
    let reply = '';
    await dispatch(ctx, {
      commandName: 'model', user: { id: '999' }, options: { getSubcommand: () => 'get' },
      async deferReply({ flags }: { flags: number }) { assert.equal(flags, MessageFlags.Ephemeral); },
      async editReply({ content }: { content: string }) { reply = content; },
    } as unknown as ChatInputCommandInteraction);
    assert.match(reply, /selected/);
    return reply;
  }
  process.env.AGENT_REASONING_EFFORT = ' HIGH ';
  for (const provider of ['codex', 'claude', 'copilot']) {
    assert.match(await get(provider), /reasoning: high/);
    agent.reasoningEffort = 'low';
    assert.match(await get(provider), /reasoning: low/);
    agent.reasoningEffort = '';
    assert.match(await get(provider), /reasoning: high/);
  }
  for (const provider of ['acp', 'antigravity']) assert.doesNotMatch(await get(provider), /reasoning:/);
  process.env.AGENT_REASONING_EFFORT = 'minimal';
  assert.match(await get('codex'), /reasoning: minimal/);
  for (const provider of ['claude', 'copilot']) assert.doesNotMatch(await get(provider), /reasoning:/);
  process.env.AGENT_REASONING_EFFORT = 'unknown';
  assert.doesNotMatch(await get('codex'), /reasoning:/);
});

test('model set accepts effort alone for the current session and requires at least one option', async t => {
  fixture(t);
  const agent = { model: 'selected', setModel: t.mock.fn(async (_id: string, _effort: string) => {}) };
  const resolve = t.mock.fn(async () => agent);
  const ctx = { agent: resolve, model: 'bot-default', providerType: 'copilot', sessionScope: () => 'personal' } as unknown as Commands;
  async function set(options: { model_id?: string; effort?: string }) {
    let response = '';
    await dispatch(ctx, {
      commandName: 'model', user: { id: '999' },
      options: {
        getSubcommand: () => 'set',
        getString(name: keyof typeof options, required?: boolean) {
          if (required) assert.ok(options[name]);
          return options[name] ?? null;
        },
      },
      async deferReply({ flags }: { flags: number }) { assert.equal(flags, MessageFlags.Ephemeral); },
      async editReply(text: string | { content: string }) { response = typeof text === 'string' ? text : text.content; },
    } as unknown as ChatInputCommandInteraction);
    return response;
  }
  assert.match(await set({}), /model_id.*effort/);
  assert.match(await set({ model_id: '  ' }), /model_id.*effort/);
  assert.equal(resolve.mock.callCount(), 0);
  assert.match(await set({ effort: 'high' }), /個人セッション.*推論レベル.*high/);
  agent.model = ''; // Leave model selection to the provider.
  await set({ effort: 'low' });
  await set({ model_id: 'new' });
  await set({ model_id: 'other', effort: 'xhigh' });
  ctx.providerType = 'acp';
  assert.match(await set({ effort: 'high' }), /推論レベル.*対応していません/);
  ctx.providerType = 'copilot';
  ctx.sessionScope = () => 'server';
  assert.match(await set({ effort: 'medium' }), /権限が必要/);
  assert.equal(resolve.mock.callCount(), 4);
  assert.deepEqual(agent.setModel.mock.calls.map(call => call.arguments), [
    ['selected', 'high'], ['', 'low'], ['new', ''], ['other', 'xhigh'],
  ]);
});

test('stats use calendar days in Japan and preserve the full breakdown in a private attachment', async t => {
  const dir = fixture(t);
  const midnight = Date.parse('2027-01-01T00:00:00+09:00');
  t.mock.method(Date, 'now', () => midnight + 1);
  const log = (time: number, model: string) => ({ startedAt: new Date(time).toISOString(), model, recv: 2, sent: 3 });
  const logs = [log(midnight, 'today'), log(midnight - 1, 'yesterday'), log(midnight + 100, 'future')];
  const day = 86_400_000;
  for (let n = 6; n <= 90; ++n) logs.push(log(midnight - n * day, 'model-' + n));
  fs.writeFileSync(path.join(dir, 'requests.json'), JSON.stringify({ logs }));
  const counter = new RequestCounter(dir);
  assert.deepEqual(counter.getDailyStats(1).map(item => item.date), ['2027-01-01']);
  assert.deepEqual(counter.getDailyStats().map(item => item.date), ['2027-01-01', '2026-12-31', '2026-12-26']);
  let session: { model: string } | undefined;
  const ctx = {
    counter, responseFilter: new ResponseFilter(dir), providerType: 'copilot', model: 'test',
    current: (i: ChatInputCommandInteraction) => {
      assert.equal(i.channelId, '123');
      return session;
    },
  } as Commands;
  async function stats(days: number | null) {
    let result!: { content: string; files?: { attachment: Buffer }[] };
    await dispatch(ctx, {
      commandName: 'stats', channelId: '123', options: { getInteger: () => days },
      async deferReply({ flags }: { flags: number }) { assert.equal(flags, MessageFlags.Ephemeral); },
      async editReply(value: typeof result) { result = value; },
    } as unknown as ChatInputCommandInteraction);
    assert.ok(result.content.length <= 2000);
    return result;
  }
  const short = await stats(null);
  assert.match(short.content, /3 req \(↓6 ↑9\)/);
  assert.match(short.content, /Model: `copilot` \/ `test`/);
  assert.doesNotMatch(short.content, /Bot 既定/);
  assert.equal(short.files, undefined);
  session = { model: 'override' };
  assert.match((await stats(1)).content, /Model: `copilot` \/ `override`（Bot 既定 `test`）/);
  const long = await stats(90);
  assert.match(long.content, /Model: `copilot` \/ `override`/);
  assert.match(long.content, /86 req \(↓172 ↑258\)/);
  const report = long.files![0].attachment.toString();
  assert.match(report, /Model: `copilot` \/ `override`/);
  assert.match(report, /model-89\(1\)/);
  assert.doesNotMatch(report, /future|model-90/);
  session.model = '';
  assert.match((await stats(1)).content, /Model: `copilot` \/ `default`（Bot 既定 `test`）/);
});

function watchCommands(filter: ResponseFilter) {
  return {
    async slash(mode: string, keywords?: string) {
      let response = '';
      await dispatch({ responseFilter: filter } as Commands, {
        commandName: 'watch', channelId: '1', user: { id: '123' },
        options: { getSubcommand: () => mode, getString: () => keywords ?? null },
        async deferReply({ flags }: { flags: number }) { assert.equal(flags, MessageFlags.Ephemeral); },
        async editReply({ content }: { content: string }) { response = content; },
      } as unknown as ChatInputCommandInteraction);
      return response;
    },
    async text(command: string) {
      let reaction = '';
      assert.equal(await textWatch({
        content: '!watch ' + command, channelId: '1', guildId: '2', author: { id: '123' },
        async react(emoji: string) { reaction = emoji; },
      } as unknown as Message, filter), true);
      return reaction;
    },
  };
}

test('watch only confirms a committed change and leaves the previous channel mode intact on failure', async t => {
  const dir = fixture(t);
  const filter = new ResponseFilter(dir);
  const { slash, text } = watchCommands(filter);
  assert.equal(await text('off'), '✅');
  const file = path.join(dir, 'watch.json');
  const before = fs.readFileSync(file, 'utf8');
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('failed to replace'); });
  assert.match(await slash('all'), /保存できません/);
  assert.match(await slash('reset'), /保存できません/);
  assert.equal(await text('mention'), '❌');
  assert.equal(await text('reset'), '❌');
  assert.equal(filter.getEffectiveMode('1'), 'off');
  assert.equal(new ResponseFilter(dir).getEffectiveMode('1'), 'off');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir), ['watch.json']);
  rename.mock.restore();
  assert.match(await slash('reset'), /✅/);
  assert.equal(new ResponseFilter(dir).getEffectiveMode('1'), 'all');
});

test('invalid watch data suspends automatic replies and is never overwritten', async t => {
  const dir = fixture(t);
  const file = path.join(dir, 'watch.json');
  for (const broken of ['{"1":', 'null', '[]']) {
    fs.writeFileSync(file, broken);
    const filter = new ResponseFilter(dir);
    assert.equal(filter.getEffectiveMode('1'), 'off');
    const { slash, text } = watchCommands(filter);
    assert.match(await slash('reset'), /保存できません/);
    assert.equal(await text('all'), '❌');
    assert.equal(fs.readFileSync(file, 'utf8'), broken);
  }
});

test('damaged channel overrides stay off and survive edits to other channels until explicitly repaired', t => {
  const dir = fixture(t);
  const file = path.join(dir, 'watch.json');
  const invalid = { '1': { mode: 'of' }, '2': { mode: 'keyword', keywords: [null] }, '3': null };
  fs.writeFileSync(file, JSON.stringify({ ...invalid, '4': { mode: 'mention' } }));
  const filter = new ResponseFilter(dir);
  assert.equal(filter.getEffectiveMode('4'), 'mention');
  assert.equal(filter.getEffectiveMode('5'), 'all');
  filter.update('4', 'off');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ...invalid, '4': { mode: 'off' } });
  const reopened = new ResponseFilter(dir);
  for (const id of Object.keys(invalid)) {
    assert.equal(filter.getEffectiveMode(id), 'off');
    assert.equal(reopened.shouldRespond({ channel: { id } } as Message, '9'), false);
  }
  reopened.update('1', 'mention');
  assert.equal(reopened.update('2', 'reset'), true);
  const repaired = new ResponseFilter(dir);
  assert.equal(repaired.getEffectiveMode('1'), 'mention');
  assert.equal(repaired.getEffectiveMode('2'), 'all');
  assert.equal(repaired.getEffectiveMode('3'), 'off');
});

test('both watch entry points retain omitted keywords and reset to the bot defaults explicitly', async t => {
  const dir = fixture(t);
  process.env.RESPONSE_KEYWORDS = 'default';
  const filter = new ResponseFilter(dir);
  const { slash, text } = watchCommands(filter);
  assert.equal(await text('keyword Foo, Bar'), '✅');
  assert.match(await slash('keyword'), /foo, bar/);
  await slash('keyword', 'HAZEL');
  await text('keyword');
  assert.deepEqual(new ResponseFilter(dir).getEffectiveKeywords('1'), ['hazel']);
  await text('reset');
  assert.match(await slash('keyword'), /default/);
});

test('watch mode changes retain channel keywords across restarts until an explicit reset', async t => {
  const dir = fixture(t);
  process.env.RESPONSE_KEYWORDS = 'default';
  await watchCommands(new ResponseFilter(dir)).slash('keyword', 'Local, Custom');
  for (const mode of ['off', 'mention', 'all']) {
    const before = watchCommands(new ResponseFilter(dir));
    assert.equal(await before.text(mode + ' ignored'), '✅');
    const reloaded = new ResponseFilter(dir);
    assert.equal(reloaded.getEffectiveMode('1'), mode);
    assert.deepEqual(reloaded.getEffectiveKeywords('2'), ['default']);
    assert.match(await watchCommands(reloaded).slash('keyword'), /local, custom/);
    await watchCommands(reloaded).slash(mode);
    assert.equal(await watchCommands(new ResponseFilter(dir)).text('keyword'), '✅');
    assert.deepEqual(new ResponseFilter(dir).getEffectiveKeywords('1'), ['local', 'custom']);
  }
  const { slash, text } = watchCommands(new ResponseFilter(dir));
  assert.match(await slash('keyword', ' , '), /local, custom/);
  await text('off');
  await slash('reset');
  assert.match(await watchCommands(new ResponseFilter(dir)).slash('keyword'), /default/);
});

test('long watch lists fit a private reply and a rejected attachment only retries the count', async t => {
  const dir = fixture(t);
  const filter = new ResponseFilter(dir);
  const update = t.mock.method(filter, 'update');
  const words = Array.from({ length: 250 }, (_, i) => 'evt' + String(i).padStart(3, '0'));
  const keywords = words.join(',');
  assert.ok(keywords.length < 2000);
  type Reply = { content: string; files?: { name: string; attachment: Buffer }[] };
  for (const input of [keywords, null]) {
    const replies: Reply[] = [];
    await dispatch({ responseFilter: filter } as Commands, {
      commandName: 'watch', channelId: '1', user: { id: '123' },
      options: { getSubcommand: () => 'keyword', getString: () => input },
      async deferReply({ flags }: { flags: number }) { assert.equal(flags, MessageFlags.Ephemeral); },
      async editReply(reply: Reply) {
        replies.push(reply);
        if (!input && reply.files) throw new Error('Cannot attach files');
      },
    } as unknown as ChatInputCommandInteraction);
    assert.equal(replies.length, input ? 1 : 2);
    assert.ok(replies[0].content.length <= 2000);
    assert.match(replies[0].content, /keyword.*250/);
    assert.equal(replies[0].files?.[0].name, 'keywords.txt');
    assert.equal(replies[0].files?.[0].attachment.toString(), words.join(', '));
    if (!input) {
      assert.equal(replies[1].content, replies[0].content);
      assert.equal(replies[1].files, undefined);
    }
    assert.deepEqual(new ResponseFilter(dir).getEffectiveKeywords('1'), words);
  }
  assert.equal(update.mock.callCount(), 2);
});

test('text watch is standalone, admin-only, and never accepts bots or webhooks', async t => {
  const filter = new ResponseFilter(fixture(t));
  const message = (content: string, id='123', bot=false, webhookId?:string) => ({
    content, author:{id,bot}, channelId:'1', guildId:'2', webhookId, react:async()=>{},
  }) as unknown as Message;
  assert.equal(await textWatch(message('please explain !watch off'),filter),false);
  await textWatch(message('!watch off','9'),filter);
  await textWatch(message('!watch off','123',true),filter);
  await textWatch(message('!watch off','123',false,'8'),filter);
  assert.equal(filter.getOverride('1'),undefined);
  await textWatch(message('!watch keyword a, B'),filter);
  assert.deepEqual(filter.getEffectiveKeywords('1'),['a','b']);
  await textWatch(message('!watch reset'),filter);
  assert.equal(filter.getOverride('1'),undefined);
});

test('ignored messages never reach the agent, downloads or learning store', async t => {
  const dir = fixture(t);
  const filter = new ResponseFilter(dir);
  const growth = new GrowthChannels(dir, '1', async () => null);
  const record = t.mock.method(growth.forChannel('1'), 'record');
  let calls = 0;
  const seen = new Set<string>();
  const ctx = {
    filter, growth, model:'test', temp:'', download:async () => assert.fail('unexpected download'),
    duplicate(id:string) { if (seen.has(id)) return true; seen.add(id); return false; },
    agent: async () => ({processMessage:async () => {calls++;}}),
  } as unknown as MessageContext;
  const message = {id:'1',guildId:'4',author:{id:'123'},content:'hello', client:{user:{id:'1'}},
    channel:{id:'1'},channelId:'1', attachments:new Map()} as unknown as Message;
  for (const extra of [{author:{bot:true}},{webhookId:'7'},{system:true},{interactionMetadata:{}}]) {
    await receive(ctx, {...message,...extra} as Message);
  }
  assert.equal(calls,0);
  await receive(ctx,{...message, guildId:null, id:'3'} as Message);
  assert.equal(record.mock.callCount(),0);
  await receive(ctx,message);
  await receive(ctx,message);
  filter.setOverride('1','off');
  await receive(ctx,{...message,id:'2'} as Message);
  assert.equal(calls,2);
  assert.equal(record.mock.callCount(),1);
});

test('only current watch overrides and request logs are loaded', t => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, 'response.json'), '{"1":{"mode":"off"}}');
  assert.equal(new ResponseFilter(dir).getOverride('1'), undefined);
  fs.writeFileSync(path.join(dir, 'watch.json'), '{"1":"off","2":{"mode":"mention"}}');
  const filter = new ResponseFilter(dir);
  assert.equal(filter.getOverride('1'), undefined);
  assert.equal(filter.getOverride('2'), 'mention');

  const requests = path.join(dir, 'requests.json');
  const logs = [{ startedAt: '2026-01-01', lastUpdated: '2026-01-01', model: 'test', recv: 1, sent: 1 }];
  fs.writeFileSync(requests, JSON.stringify(logs));
  assert.deepEqual(new RequestCounter(dir).getLogs(), []);
  fs.writeFileSync(requests, JSON.stringify({ logs }));
  assert.deepEqual(new RequestCounter(dir).getLogs(), logs);
});
