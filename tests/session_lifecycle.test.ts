import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import * as acp from '@agentclientprotocol/sdk';
import { CopilotClient } from '@github/copilot-sdk';
import type { ChatInputCommandInteraction } from 'discord.js';
import { Bot } from '../src/core/bot.js';
import { CopilotClientManager } from '../src/core/client.js';
import type { Messenger } from '../src/core/messenger.js';
import { run as clear } from '../src/discord/commands/clear.js';
import type { Commands } from '../src/discord/commands/types.js';
import type { AcpProvider } from '../src/providers/acp.js';
import { GenericAcpProvider } from '../src/providers/acp_generic.js';
import { AntigravityCodeProvider } from '../src/providers/antigravity.js';
import { CodexCodeProvider } from '../src/providers/codex.js';
import { CopilotCodeProvider, type CopilotProviderContext } from '../src/providers/copilot.js';
import { sessionFile, readSessionFile, writeSessionFile } from '../src/providers/session_state.js';

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaede-sessions-'));
  const workspaceDir = path.join(root, 'workspace');
  const env = process.env;
  process.env = {
    WORKSPACE_DIR: workspaceDir, CONFIG_DIR: path.join(root, 'config'), TEMPORARY_DIR: path.join(root, 'temp'),
    AGENT_NAME: 'test', AGENT_PROVIDER: 'copilot',
  };
  t.after(() => {
    process.env = env;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { workspaceDir, channelId: '2', sessionKey: 'test_2', messenger: {} as Messenger };
}

for (const fail of [false, true]) {
  test('new requests wait for a fresh agent when /clear ' + (fail ? 'fails' : 'succeeds'), async t => {
    setup(t);
    const gate = Promise.withResolvers<void>();
    const deliveries: string[] = [];
    class FakeAgent {
      disposed = false;
      async dispose() { this.disposed = true; }
      async deleteSession() { assert.ok(this.disposed); await gate.promise; }
      async processMessage() { if (!this.disposed) deliveries.push('delivered'); }
    }
    class Harness extends Bot {
      async start() {}
      protected createMessenger() { return {} as Messenger; }
      protected getBotId() { return '0'; }
      protected async loadAgentClass() { this.agentClass = FakeAgent as unknown as NonNullable<typeof this.agentClass>; }
      acquire(id = '2') { return this.getOrCreateAgent(id); }
      reset() { return this.clearAgent('2'); }
    }
    const bot = new Harness();
    // An existing session may only be on disk after a restart.
    const old = fail ? undefined : await bot.acquire();
    const clearing = bot.reset();
    assert.equal(bot.reset(), clearing);
    const requests = [bot.acquire(), bot.acquire()].map(async p => {
      const next = await p;
      await next.processMessage({ id: '1', channelId: '2', author: 'mock', content: 'hello' }, []);
      return next;
    });
    assert.notEqual(await bot.acquire('3'), old);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(deliveries.length, 0);
    const settled = fail ? assert.rejects(clearing, /delete failed/) : clearing;
    if (fail) gate.reject(new Error('delete failed'));
    else gate.resolve();
    await settled;
    const [first, second] = await Promise.all(requests);
    assert.equal(first, second);
    assert.notEqual(first, old);
    assert.equal(deliveries.length, 2);
    await bot.shutdown();
  });
}

test('/clear reports unconfirmed deletion without exposing provider errors', async () => {
  let reply = '';
  await clear({
    sessionScope: () => 'personal', clear: async () => { throw new Error('private detail'); },
  } as unknown as Commands, {
    deferReply: async () => {}, editReply: async ({ content }: { content: string }) => { reply = content; },
  } as unknown as ChatInputCommandInteraction);
  assert.match(reply, /履歴が残っている/);
  assert.doesNotMatch(reply, /リセットしました|private detail/);
});

function copilot(t: TestContext, client: object, voice = false) {
  const context = setup(t);
  if (voice) process.env.VOICE_ENABLED = '1';
  const loadTools = t.mock.fn(async () => []);
  const provider = new CopilotCodeProvider({
    ...context, clientManager: { getClient: async () => client }, getModel: () => 'mock',
    getReasoningEffort: () => '', createToolContext: () => ({ messenger: context.messenger }),
    functionLoader: { loadTools, createTools: () => [] },
  } as unknown as CopilotProviderContext);
  return { provider, loadTools, messenger: context.messenger, workspaceDir: context.workspaceDir };
}

test('Copilot shares one startup attempt and retries after a transient failure', async t => {
  setup(t);
  const manager = new CopilotClientManager();
  let calls = 0;
  t.mock.method(CopilotClient.prototype, 'start', async () => {
    if (++calls === 1) throw new Error('spawn copilot EAGAIN');
  });
  const stop = t.mock.method(CopilotClient.prototype, 'stop', async () => {});
  await Promise.all([manager.getClient(), manager.getClient()].map(p => assert.rejects(p, /EAGAIN/)));
  assert.equal(calls, 1);
  assert.equal(stop.mock.callCount(), 1);
  const client = await manager.getClient();
  assert.equal(await manager.getClient(), client);
  assert.equal(calls, 2);
  manager.invalidate();
});

test('a late Copilot startup cannot replace or invalidate its successor', async t => {
  setup(t);
  const manager = new CopilotClientManager();
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  t.mock.method(CopilotClient.prototype, 'start', async () => {
    if (manager.generation === 0) { started.resolve(); await pending.promise; }
  });
  const stop = t.mock.method(CopilotClient.prototype, 'stop', async () => {});
  const first = manager.getClient();
  await started.promise;
  manager.invalidate();
  const replacement = await manager.getClient();
  pending.resolve();
  await assert.rejects(first, /Connection is closed/);
  assert.equal(await manager.getClient(), replacement);
  assert.equal(stop.mock.callCount(), 1);
  assert.notEqual(stop.mock.calls[0].this, replacement);
  manager.invalidate();
  assert.equal(stop.mock.calls[1].this, replacement);
});

test('Copilot resumes peers on the new client and isolates late failures from the stopped client', async t => {
  const { provider: a } = copilot(t, {});
  const manager = new CopilotClientManager();
  a['context'].clientManager = manager;
  const peer = (sessionKey: string) => new CopilotCodeProvider({ ...a['context'], sessionKey, messenger: {} as Messenger });
  const b = peer('b'), c = peer('c');
  const delayed = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const calls: string[] = [];
  let generation = 0;
  t.mock.method(CopilotClient.prototype, 'start', async () => { generation++; });
  const stop = t.mock.method(CopilotClient.prototype, 'stop', async () => {});
  t.mock.method(CopilotClient.prototype, 'getSessionMetadata', async () => ({}));
  t.mock.method(CopilotClient.prototype, 'resumeSession', async (id: string) => {
    const born = generation;
    let notify: (event: { type: string }) => void;
    return {
      on(listener: string | typeof notify) {
        if (typeof listener === 'function') notify = listener;
        return () => {};
      },
      async send({ prompt }: { prompt: string }) {
        calls.push([born, id, prompt].join('/'));
        if (prompt === 'delayed') { started.resolve(); await delayed.promise; }
        if (prompt === 'fail' || born !== generation) throw new Error('Connection is closed');
        notify({ type: 'session.idle' });
      },
      async disconnect() {},
    };
  });
  const send = (provider: CopilotCodeProvider, prompt: string) => provider.sendPrompt(prompt)
    .catch(error => provider.handleSendError(error));
  await b.sendPrompt('first');
  const inflight = send(c, 'delayed');
  await started.promise;
  assert.equal(await send(a, 'fail'), 'connection');
  await a.sendPrompt('retry');
  delayed.resolve();
  assert.equal(await inflight, 'connection');
  await b.sendPrompt('next');
  await c.sendPrompt('retry');
  assert.deepEqual(calls, ['1/session_b/first', '1/session_c/delayed', '1/session_test_2/fail',
    '2/session_test_2/retry', '2/session_b/next', '2/session_c/retry']);
  assert.equal(stop.mock.callCount(), 1);
  await Promise.all([a.dispose(), b.dispose(), c.dispose()]);
  manager.invalidate();
});

test('Copilot session config resolves the bot effort after an override is cleared', async t => {
  const { provider } = copilot(t, {});
  const config = async () => (await provider['buildSessionConfig']()).config;
  process.env.AGENT_REASONING_EFFORT = ' HIGH ';
  assert.equal((await config()).reasoningEffort, 'high');
  provider['context'].getReasoningEffort = () => 'low';
  assert.equal((await config()).reasoningEffort, 'low');
  provider['context'].getReasoningEffort = () => '';
  assert.equal((await config()).reasoningEffort, 'high');
  process.env.AGENT_REASONING_EFFORT = 'minimal';
  assert.equal((await config()).reasoningEffort, undefined);
  await provider.dispose();
});

test('voice Copilot refreshes changed workspace instructions on the next turn without clearing history', async t => {
  const systems: string[] = [], sends: string[] = [];
  const ids: string[] = [];
  let connected = false;
  function open(id: string, config: { systemMessage: { content: string } }) {
    assert.equal(connected, false);
    connected = true;
    ids.push(id);
    systems.push(config.systemMessage.content);
    let notify: (event: { type: string }) => void;
    return {
      on(listener: string | typeof notify) {
        if (typeof listener === 'function') notify = listener;
        return () => {};
      },
      async send({ prompt }: { prompt: string }) {
        sends.push(prompt);
        notify({ type: 'session.idle' });
      },
      async disconnect() {
        await new Promise(resolve => setImmediate(resolve));
        connected = false;
      },
    };
  }
  type Config = Parameters<typeof open>[1] & { sessionId: string };
  const createSession = t.mock.fn(async (config: Config) => open(config.sessionId, config));
  const { provider, loadTools, workspaceDir } = copilot(t, {
    getSessionMetadata: async () => ids.length ? {} : undefined,
    createSession, resumeSession: open,
  }, true);
  const write = (name: string, text: string) => fs.writeFileSync(path.join(workspaceDir, name), text);
  fs.mkdirSync(path.join(workspaceDir, 'prompts'), { recursive: true });
  write('config.json', '{"language":"ja","replyStyle":"natural"}');
  write('personality.md', '古い口調');
  write('AGENTS.md', '## 会話の方針\n方針A\n## 運用\n手順1');
  await provider.sendPrompt('first');
  assert.match(systems[0], /古い口調/);
  assert.match(systems[0], /方針A/);
  // An unrelated section, whitespace or a new mtime must not invalidate the session.
  write('AGENTS.md', '## 会話の方針\n方針A\n## 運用\n手順2');
  write('personality.md', '古い口調\n');
  await provider.sendPrompt('second');
  assert.equal(loadTools.mock.callCount(), 1);
  write('personality.md', '新しい口調');
  await provider.sendPrompt('third');
  assert.match(systems[1], /新しい口調/);
  assert.doesNotMatch(systems[1], /古い口調/);
  write('config.json', '{"language":"ja","replyStyle":"concise"}');
  await provider.sendPrompt('fourth');
  assert.match(systems[2], /Response style: concise/);
  write('AGENTS.md', '## 会話の方針\n方針B');
  await provider.sendPrompt('fifth');
  assert.match(systems[3], /方針B/);
  write('prompts/chat.md', '追加の指示');
  await provider.sendPrompt('sixth');
  assert.match(systems[4], /追加の指示/);
  fs.unlinkSync(path.join(workspaceDir, 'prompts/chat.md'));
  await provider.sendPrompt('seventh');
  assert.doesNotMatch(systems[5], /追加の指示/);
  assert.deepEqual(ids, Array(6).fill('session_test_2'));
  assert.equal(createSession.mock.callCount(), 1);
  assert.equal(loadTools.mock.callCount(), 6);
  assert.deepEqual(sends, ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh']);
  await provider.dispose();
});

test('voice prefill uses a disposable copy with the real prefix, one output token and inert tools', async t => {
  const source = 'session_test_2';
  const fork = t.mock.fn(async () => ({ sessionId: 'temporary' }));
  const deleted: string[] = [];
  let prepared: any;
  let usage!: () => void;
  const abort = t.mock.fn(async () => {});
  const disconnect = t.mock.fn(async () => {});
  const sendAndWait = t.mock.fn(async ({ source }: { source: string }) => {
    assert.equal(source, 'system');
    usage();
    throw new Error('aborted after usage');
  });
  const { provider, workspaceDir } = copilot(t, {
    rpc: { sessions: { fork } },
    getSessionMetadata: async (id: string) => { assert.equal(id, source); return {}; },
    async resumeSession(id: string, config: unknown) {
      assert.equal(id, 'temporary');
      prepared = config;
      return { abort, disconnect, sendAndWait, on(type: string, cb: () => void) {
        assert.equal(type, 'assistant.usage');
        usage = cb;
      } };
    },
    async deleteSession(id: string) { deleted.push(id); },
  }, true);
  fs.mkdirSync(workspaceDir);
  fs.writeFileSync(path.join(workspaceDir, 'config.json'), '{"language":"ja","replyStyle":"natural"}');
  fs.writeFileSync(path.join(workspaceDir, 'personality.md'), 'テスト');
  const signal = new AbortController().signal;
  await provider.warmVoice(signal, 'mock', '');
  assert.equal(fork.mock.callCount(), 0);
  process.env.COPILOT_PROVIDER_BASE_URL = 'http://localhost:1234/v1';
  await provider.warmVoice(signal, 'selected', 'low');
  assert.deepEqual(fork.mock.calls[0].arguments, [{ sessionId: source }]);
  assert.equal(prepared.provider.maxOutputTokens, 1);
  assert.equal(prepared.model, 'selected');
  assert.equal(prepared.reasoningEffort, 'low');
  assert.equal(prepared.continuePendingWork, false);
  assert.equal(prepared.systemMessage.content, provider['systemInstructions']());
  const folder = prepared.systemMessage.sections.runtime_instructions.action;
  assert.equal(folder('session-state/temporary/files'), 'session-state/' + source + '/files');
  assert.equal(prepared.onPermissionRequest().kind, 'reject');
  assert.equal(prepared.hooks.onPreToolUse({ toolName: 'bash' }).permissionDecision, 'deny');
  assert.equal((await prepared.onElicitationRequest()).action, 'cancel');
  await assert.rejects(prepared.onUserInputRequest());
  const send = prepared.tools.find((t: { name: string }) => t.name === 'send_message');
  assert.throws(() => send.handler({ content: 'unwanted' }), /Warmup only/);
  assert.equal(sendAndWait.mock.callCount(), 1);
  assert.equal(abort.mock.callCount(), 1);
  assert.equal(disconnect.mock.callCount(), 1);
  assert.deepEqual(deleted, ['temporary']);
  process.env.AGENT_REASONING_EFFORT = ' HIGH ';
  await provider.warmVoice(signal, 'selected', '');
  assert.equal(prepared.reasoningEffort, 'high');
  await provider.dispose();
});

test('a real message preempts a cold voice warmup without waiting on it or cancelling the real session', async t => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const abort = t.mock.fn(async () => {});
  const deleted: string[] = [], sent: string[] = [];
  let temporary = '';
  const { provider, workspaceDir } = copilot(t, {
    getSessionMetadata: async () => undefined,
    async createSession({ sessionId, provider }: { sessionId: string; provider: { maxOutputTokens?: number } }) {
      if (sessionId !== 'session_test_2') {
        assert.ok(!temporary);
        temporary = sessionId;
        return {
          async sendAndWait() { started.resolve(); await finish.promise; },
          abort, on() {}, async disconnect() {},
        };
      }
      assert.equal(provider.maxOutputTokens, undefined);
      let notify: (event: { type: string }) => void;
      return {
        on(listener: string | typeof notify) {
          if (typeof listener === 'function') notify = listener;
          return () => {};
        },
        async send({ prompt }: { prompt: string }) { sent.push(prompt); notify({ type: 'session.idle' }); },
        async disconnect() {},
      };
    },
    async deleteSession(id: string) { deleted.push(id); },
  }, true);
  fs.mkdirSync(workspaceDir);
  process.env.COPILOT_PROVIDER_BASE_URL = 'http://localhost:1234/v1';
  const controller = new AbortController();
  const pending = provider.warmVoice(controller.signal, 'mock', '');
  await started.promise;
  await provider.warmVoice(controller.signal, 'mock', '');
  await provider.sendPrompt('real speech');
  assert.deepEqual(sent, ['real speech']);
  assert.equal(abort.mock.callCount(), 1);
  finish.reject(new Error('interrupted'));
  await pending;
  assert.deepEqual(deleted, [temporary]);
  assert.ok(!controller.signal.aborted);
  await provider.dispose();
});

test('Copilot loads function tools once per live session and reloads them on resume', async t => {
  const prompts: string[] = [];
  const session = () => {
    let notify: (event: { type: string }) => void;
    return {
      on(listener: string | typeof notify) {
        if (typeof listener === 'function') notify = listener;
        return () => {};
      },
      async send({ prompt }: { prompt: string }) { prompts.push(prompt); notify({ type: 'session.idle' }); },
      async disconnect() {},
    };
  };
  const { provider, loadTools, messenger } = copilot(t, {
    getSessionMetadata: async () => prompts.length ? {} : undefined,
    createSession: session, resumeSession: session,
  });
  await provider.sendPrompt('first');
  await provider.sendPrompt('second');
  messenger.activeRequest = { signal: AbortSignal.abort() } as Messenger['activeRequest'];
  await assert.rejects(provider.sendPrompt('cancelled'), { name: 'AbortError' });
  messenger.activeRequest = undefined;
  assert.equal(loadTools.mock.callCount(), 1);
  await provider.setModel();
  await provider.sendPrompt('third');
  assert.equal(loadTools.mock.callCount(), 2);
  assert.deepEqual(prompts, ['first', 'second', 'third']);
  await provider.dispose();
});

for (const cancelNext of [false, true]) {
  const outcome = cancelNext ? 'drops a cancelled follow-up' : 'resumes the same session';
  test('Copilot waits for the previous disconnect and ' + outcome, async t => {
    const sent = Promise.withResolvers<void>();
    const detached = Promise.withResolvers<void>();
    const calls: string[] = [];
    const { provider, messenger } = copilot(t, {
      async getSessionMetadata(id: string) {
        calls.push('lookup ' + id);
        return calls.length === 1 ? undefined : { sessionId: id };
      },
      async createSession() {
        return {
          on() { return () => {}; },
          async send() { sent.resolve(); },
          async abort() {},
          async disconnect() { calls.push('disconnect'); await detached.promise; calls.push('detached'); },
        };
      },
      async resumeSession(id: string) {
        calls.push('resume ' + id);
        let notify: (event: { type: string }) => void;
        return {
          on(listener: string | typeof notify) {
            if (typeof listener === 'function') notify = listener;
            return () => {};
          },
          async send() { calls.push('sent'); notify({ type: 'session.idle' }); },
          async disconnect() {},
        };
      },
    });
    const first = new AbortController();
    messenger.activeRequest = { signal: first.signal } as Messenger['activeRequest'];
    const speaking = provider.sendPrompt('speech');
    await sent.promise;
    first.abort();
    await assert.rejects(speaking, /cancelled/);

    const next = new AbortController();
    messenger.activeRequest = { signal: next.signal } as Messenger['activeRequest'];
    const followup = provider.sendPrompt('follow-up');
    await new Promise(resolve => setImmediate(resolve));
    if (cancelNext) next.abort();
    detached.resolve();
    if (cancelNext) await assert.rejects(followup, { name: 'AbortError' });
    else await followup;
    await provider.dispose();
    assert.deepEqual(calls, [
      'lookup session_test_2', 'disconnect', 'detached',
      ...(cancelNext ? [] : ['lookup session_test_2', 'resume session_test_2', 'sent']),
    ]);
  });
}

test('cancelling while Copilot loads tools prevents opening the session', async t => {
  const { provider, messenger } = copilot(t, {});
  const controller = new AbortController();
  messenger.activeRequest = { signal: controller.signal } as Messenger['activeRequest'];
  const sending = provider.sendPrompt('cancelled');
  controller.abort();
  await assert.rejects(sending, { name: 'AbortError' });
});

test('Copilot never discards a conversation on resume or tool errors, and creates only missing sessions', async t => {
  let existing = true;
  const calls: string[] = [];
  const client = {
    getSessionMetadata: async (sessionId: string) => existing ? { sessionId } : undefined,
    resumeSession: async () => { calls.push('resume'); throw new Error('resume failed'); },
    deleteSession: async () => { calls.push('delete'); throw new Error('delete failed'); },
    createSession: async () => { calls.push('create'); return { on() {}, async disconnect() {} }; },
  };
  const { provider } = copilot(t, client);
  const open = () => provider['ensureSession']();
  await assert.rejects(open(), /resume failed/);
  await provider.handleSendError(new Error('No tool output found for function call'));
  assert.deepEqual(calls, ['resume']);
  await assert.rejects(provider.deleteSession(), /delete failed/);
  existing = false;
  await provider.deleteSession();
  await open();
  await provider.dispose();
  assert.deepEqual(calls, ['resume', 'delete', 'create']);
});

test('Claude propagates unknown lookup and delete errors and accepts missing sessions', async t => {
  const context = setup(t);
  const source = `
    let lookup = 0, deletion = 0;
    export function query() {}
    export function getSessionInfo() { if (!lookup++) throw new Error('lookup failed'); }
    export function deleteSession(id, {dir}) {
      if (!deletion++) throw new Error('delete failed');
      throw new Error('Session ' + id + ' not found in project directory for ' + dir);
    }`;
  const hook = registerHooks({
    resolve(name, context, next) {
      if (name === '@anthropic-ai/claude-agent-sdk') return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      return next(name, context);
    },
  });
  t.after(() => hook.deregister());
  const { ClaudeCodeProvider } = await import('../src/providers/claude.js');
  const provider = new ClaudeCodeProvider(context);
  const open = () => provider['resolveSessionOptions'](context.workspaceDir);
  await assert.rejects(open(), /lookup failed/);
  assert.ok((await open()).sessionId);
  await assert.rejects(provider.deleteSession(), /delete failed/);
  await provider.deleteSession();
});

test('Codex retries unreadable state, preserves malformed data, and reports failed unlinks', async t => {
  const context = setup(t);
  const provider = new CodexCodeProvider(context);
  const file = sessionFile('codex-threads', context.sessionKey);
  await provider.deleteSession();
  const reopened = new CodexCodeProvider(context);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"private');
  await assert.rejects(reopened['ensureThreadStateLoaded'](), /Invalid saved session/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"private');
  await writeSessionFile(file, { threadId: 'kept' });
  await reopened['ensureThreadStateLoaded']();
  assert.equal(reopened['threadId'], 'kept');
  await reopened.deleteSession();
  assert.equal(fs.existsSync(file), false);
  fs.mkdirSync(file);
  await assert.rejects(reopened.deleteSession());
});

test('Codex exec keeps the voice and slash rules in config and editable preferences off argv', async t => {
  const context = setup(t);
  context.messenger = { clearStatus() {}, stopTyping() {} } as Messenger;
  fs.mkdirSync(context.workspaceDir);
  const preference = path.join(context.workspaceDir, 'personality.md');
  fs.writeFileSync(preference, 'ワークスペースの口調');
  process.env.VOICE_ENABLED = '1';
  process.env.CODEX_BASE_URL = 'https://custom.invalid/v1';
  const file = sessionFile('codex-threads', context.sessionKey);
  await writeSessionFile(file, { threadId: 'legacy' });
  const provider = new CodexCodeProvider(context);
  t.after(() => provider.dispose());
  const instructions = provider['buildCodexConfig'](false).developer_instructions;
  assert.match(instructions, /slash_command/);
  assert.match(instructions, /Irodori-TTS v5/);
  assert.doesNotMatch(instructions, /ワークスペースの口調/);
  const turns: string[] = [];
  provider['getCodex'] = () => ({
    resumeThread(id: string) {
      assert.equal(id, 'legacy');
      return { async runStreamed(input: string) {
        turns.push(input);
        return { events: [{ type: 'thread.started', thread_id: id }] };
      } };
    },
  }) as unknown as ReturnType<CodexCodeProvider['getCodex']>;
  await provider.sendPrompt('first');
  fs.writeFileSync(preference, '新しい口調');
  await provider.sendPrompt('second');
  assert.match(turns[0], /ワークスペースの口調/);
  assert.match(turns[0], /slash_command/);
  assert.match(turns[1], /新しい口調/);
  assert.doesNotMatch(turns[1], /slash_command|Irodori-TTS v5|ワークスペースの口調/);
});

test('Codex replaces only a missing saved thread before any events arrive', async t => {
  const context = setup(t);
  context.messenger = { clearStatus() {}, stopTyping() {} } as Messenger;
  const file = sessionFile('codex-threads', context.sessionKey);
  await writeSessionFile(file, { threadId: 'kept' });
  const provider = new CodexCodeProvider(context);
  process.env.CODEX_APPROVAL_POLICY = 'on-failure';
  const missing = (id: string) => new Error('Codex Exec exited with code 1: Reading prompt from stdin...\n' +
    `Error: thread/resume: thread/resume failed: no rollout found for thread id ${id} (code -32600)\n`);
  let failure = new Error('connection failed');
  let started = false;
  let created = 0;
  provider['getCodex'] = () => ({
    resumeThread(id: string) {
      assert.equal(id, 'kept');
      return { runStreamed: async () => ({ events: (async function* () {
        if (started) yield { type: 'turn.started' };
        throw failure;
      })() }) };
    },
    startThread() {
      created++;
      return { runStreamed: async () => ({ events: [{ type: 'thread.started', thread_id: 'fresh' }] }) };
    },
  }) as unknown as ReturnType<CodexCodeProvider['getCodex']>;
  const send = () => provider.sendPrompt('hello');
  await assert.rejects(send(), failure);
  failure = missing('unrelated');
  await assert.rejects(send(), failure);
  failure = missing('kept');
  started = true;
  await assert.rejects(send(), failure);
  assert.equal(created, 0);
  assert.equal((await readSessionFile(file, 'threadId'))?.id, 'kept');
  started = false;
  await send();
  assert.equal(created, 1);
  assert.equal((await readSessionFile(file, 'threadId'))?.id, 'fresh');
});

test('clearing while Codex reads its local session prevents sending the old prompt', async t => {
  const context = setup(t);
  const controller = new AbortController();
  context.messenger = { activeRequest: { signal: controller.signal } } as Messenger;
  const provider = new CodexCodeProvider(context);
  provider['getCodex'] = () => assert.fail('provider should not start');
  const handling = provider.sendPrompt('old prompt');
  controller.abort();
  await assert.rejects(handling, { name: 'AbortError' });
});

for (const Provider of [GenericAcpProvider, AntigravityCodeProvider]) {
  test(Provider.name + ' only replaces explicitly missing sessions', async t => {
    const context = setup(t);
    const provider: AcpProvider = new Provider(context);
    const file = sessionFile(provider['getStateSubdir'](), context.sessionKey);
    await writeSessionFile(file, { sessionId: 'kept' });
    let error: Error = new Error('peer unavailable');
    const active = {
      capabilities: { loadSession: true },
      connection: { agent: { request: async (method: unknown) => {
        if (method === acp.methods.agent.session.load) throw error;
        if (method === acp.methods.agent.session.new) return { sessionId: 'fresh' };
        return {};
      } } },
    } as unknown as Parameters<typeof provider['ensureSession']>[0];
    provider['getMcpServers'] = () => [];
    provider['active'] = active;
    const open = () => provider['ensureSession'](active);
    await assert.rejects(open(), /peer unavailable/);
    error = acp.RequestError.sessionNotFound('unrelated');
    await assert.rejects(open(), error);
    error = new acp.RequestError(-32002, 'Session not found: unrelated');
    await assert.rejects(open(), error);
    error = new acp.RequestError(-32002, 'Session not found: kept', { sessionId: 'unrelated' });
    await assert.rejects(open(), error);
    assert.equal((await readSessionFile(file, 'sessionId'))?.id, 'kept');
    error = new acp.RequestError(-32002, 'Session not found: kept');
    if (Provider === GenericAcpProvider) {
      await assert.rejects(open(), error);
      error = acp.RequestError.sessionNotFound('kept');
    }
    await open();
    assert.equal((await readSessionFile(file, 'sessionId'))?.id, 'fresh');
    provider['active'] = undefined;
    await provider.deleteSession();
    assert.equal(fs.existsSync(file), false);
  });
}

function codexAppServer(t: TestContext) {
  const context = setup(t);
  fs.mkdirSync(context.workspaceDir, { recursive: true });
  const calls = path.join(context.workspaceDir, 'calls');
  const cli = path.join(context.workspaceDir, 'codex.cjs');
  const account = path.join(context.workspaceDir, 'account');
  fs.writeFileSync(account, 'chatgpt');
  process.env.CODEX_PATH = cli;
  fs.writeFileSync(cli, `#!${process.execPath}
const fs = require('node:fs');
const { createInterface } = require('node:readline');
const send = value => console.log(JSON.stringify(value));
if (process.argv[2] !== 'app-server') process.exit(2);
createInterface({input:process.stdin}).on('line', line => {
  const { method, id, params } = JSON.parse(line);
  if (method === 'account/login/start') {
    if (params.type !== 'apiKey' || params.apiKey !== 'test-configured-key' ||
        process.env.CODEX_API_KEY || process.argv.includes(params.apiKey) ||
        !process.argv.includes('cli_auth_credentials_store="ephemeral"')) process.exit(3);
    send({id,result:{type:'apiKey'}});
  }
  fs.appendFileSync('calls', JSON.stringify({ id, method, pid: process.pid, params: method === 'account/login/start' ? {} : params })+'\\n');
  const reply = result => send({id, result});
  if (method === 'initialize') reply({});
  if (method === 'account/read') reply({account:{type:fs.readFileSync('account','utf8')}});
  if (method === 'thread/inject_items') reply({});
  if (method === 'thread/resume' && fs.existsSync('block-once')) {
    fs.unlinkSync('block-once');
    return;
  }
  if (method === 'thread/resume' && fs.existsSync('lock-once')) {
    fs.unlinkSync('lock-once');
    return send({id,error:{code:-32600,message:'thread ' + params.threadId + ' already has an active writer'}});
  }
  if (method === 'thread/resume' && params.threadId === 'missing') {
    send({id,error:{code:-32600,message:'no rollout found for thread id missing'}});
  } else if (method === 'thread/start' || method === 'thread/resume') {
    const data = params.initialTurnsPage && fs.existsSync('latest') ? [JSON.parse(fs.readFileSync('latest','utf8'))] : [];
    reply({thread:{id:'saved'}, initialTurnsPage:{data}});
  }
  if (method === 'thread/sample') {
    if (fs.existsSync('unsupported')) return send({id,error:{code:-32601,message:'unsupported'}});
    if (!fs.existsSync('stall')) reply({sourceTurnId:params.expectedTurnId, text:null, inputTokens:100, cachedInputTokens:90, outputTokens:1});
  }
  if (method === 'thread/sample/cancel' && fs.existsSync('late')) {
    send({id:params.requestId,error:{code:-32000,message:'sample cancelled'}});
    reply({});
  }
  if (method === 'turn/start') {
    const threadId = params.threadId, turnId = 'turn-' + id;
    const item = {type:'mcpToolCall',id:'tool',server:'discord',tool:'send_message',status:'inProgress',arguments:{}};
    send({method:'item/started',params:{threadId,turnId,item}});
    reply({turn:{id:turnId}});
    if (params.input[0].text !== 'wait') {
      send({method:'item/completed',params:{threadId,turnId,item:{...item,status:'failed'}}});
      send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}});
    }
  }
});
`, { mode: 0o700 });
  const records = () => fs.readFileSync(calls, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const failures = t.mock.fn();
  const onTool = t.mock.fn((): void => {});
  context.messenger = { clearStatus() {}, stopTyping() {}, setStatus: onTool, onToolFailure: failures } as unknown as Messenger;
  const file = sessionFile('codex-threads', context.sessionKey);
  const options = { model: 'test', reasoningEffort: 'low' as const };
  const provider = new CodexCodeProvider(context);
  t.after(() => provider.dispose());
  return { context, provider, file, options, calls, records, account, failures, onTool };
}

test('Codex retries a failed reference save on a warm thread without replaying the prompt', async t => {
  const { context, provider, file, records, options } = codexAppServer(t);
  const rename = fs.promises.rename;
  let writes = 0;
  t.mock.method(fs.promises, 'rename', async (from: string, to: string) => {
    if (to === file && ++writes === 1) throw new Error('ENOSPC');
    return rename(from, to);
  });
  await provider.sendPrompt('first', options);
  assert.equal(fs.existsSync(file), false);
  await provider.sendPrompt('second', options);
  await provider.sendPrompt('third', options);
  assert.equal(writes, 2);
  assert.equal((await readSessionFile(file, 'threadId'))?.id, 'saved');
  assert.equal(records().filter(r => r.method === 'thread/start').length, 1);
  assert.deepEqual(records().filter(r => r.method === 'turn/start').map(r => r.params.input[0].text),
    ['first', 'second', 'third']);
  provider.dispose();
  const reopened = new CodexCodeProvider(context);
  t.after(() => reopened.dispose());
  await reopened.sendPrompt('resume', options);
  assert.equal(records().find(r => r.method === 'thread/resume').params.threadId, 'saved');
});

test('clearing a Codex session waits for a pending retry and prevents the next turn', async t => {
  const { provider, file, records, options } = codexAppServer(t);
  const rename = fs.promises.rename;
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let writes = 0;
  t.mock.method(fs.promises, 'rename', async (from: string, to: string) => {
    if (to === file) {
      if (++writes === 1) throw new Error('ENOSPC');
      started.resolve();
      await pending.promise;
    }
    return rename(from, to);
  });
  await provider.sendPrompt('first', options);
  const sending = provider.sendPrompt('cancelled', options);
  await started.promise;
  const clearing = provider.deleteSession();
  pending.resolve();
  await Promise.all([clearing, assert.rejects(sending, { name: 'AbortError' })]);
  assert.equal(fs.existsSync(file), false);
  assert.equal(records().filter(r => r.method === 'turn/start').length, 1);
});

test('Codex keeps the app-server warm, resumes saved threads, and checks auth before each turn', async t => {
  const { context, provider: first, file, options, records, account, failures, onTool } = codexAppServer(t);
  context.messenger.activeRequest = {} as Messenger['activeRequest'];
  await writeSessionFile(file, { threadId: 'missing' });
  await first.sendPrompt('hello', options);
  await first.sendPrompt('again', options);
  assert.equal((await readSessionFile(file, 'threadId'))?.id, 'saved');
  assert.equal(new Set(records().map(r => r.pid)).size, 1);
  assert.deepEqual(records().map(r => r.method), ['initialize','initialized','account/read','thread/resume',
    'thread/start','turn/start','account/read','turn/start']);
  const opened = records().find(r => r.method === 'thread/start').params;
  assert.equal(opened.cwd, context.workspaceDir);
  assert.equal(opened.sandbox, 'workspace-write');
  assert.ok(opened.config.mcp_servers.discord);
  assert.equal(records().find(r => r.method === 'turn/start').params.effort, 'low');
  assert.equal(failures.mock.callCount(), 2);
  assert.equal(context.messenger.activeRequest!.toolStarted, true);
  first.dispose();

  const next = new CodexCodeProvider(context);
  t.after(() => next.dispose());
  await next.sendPrompt('resume', options);
  assert.equal(records().filter(r => r.method === 'thread/resume').at(-1).params.threadId, 'saved');

  const started = Promise.withResolvers<void>();
  onTool.mock.mockImplementation(() => started.resolve());
  const pending = next.sendPrompt('wait', options);
  await started.promise;
  next.sendToTerminal('\x03');
  await assert.rejects(pending, { name: 'AbortError' });

  fs.writeFileSync(account, 'apiKey');
  await next.sendPrompt('saved API key', options);
  next.dispose();

  process.env.CODEX_API_KEY = 'test-configured-key';
  const before = records().length;
  await next.sendPrompt('configured API key', options);
  await next.sendPrompt('continue', options);
  assert.deepEqual(records().slice(before).map(r => r.method), ['initialize', 'initialized', 'account/login/start',
    'account/read', 'thread/resume', 'turn/start', 'account/read', 'turn/start']);
  fs.writeFileSync(account, 'chatgpt');
  await assert.rejects(next.sendPrompt('only with configured key', options), /authentication failed/);
  assert.equal(records().at(-1).method, 'account/read');
});

test('Codex voice warmup resumes a saved thread without sending a turn or rewriting its reference', async t => {
  const { provider, file, options, records } = codexAppServer(t);
  await writeSessionFile(file, { threadId: 'saved', updatedAt: 'original' });
  const original = fs.readFileSync(file);
  await provider.warmVoice(new AbortController().signal, options);
  const warm = records();
  assert.deepEqual(warm.map(r => r.method), ['initialize', 'initialized', 'account/read', 'thread/resume']);
  const resume = warm.at(-1).params;
  assert.equal(resume.threadId, 'saved');
  assert.equal(resume.model, options.model);
  assert.equal(resume.config.model_reasoning_effort, options.reasoningEffort);
  assert.deepEqual(fs.readFileSync(file), original);

  await provider.sendPrompt('first speech', options);
  const all = records();
  assert.equal(new Set(all.map(r => r.pid)).size, 1);
  assert.deepEqual(all.slice(warm.length).map(r => r.method), ['account/read', 'thread/inject_items', 'turn/start']);
  const update = all.at(-2).params;
  assert.equal(update.threadId, 'saved');
  assert.equal(update.items[0].role, 'developer');
  assert.equal(update.items[0].content[0].text, resume.config.developer_instructions);
  assert.match(update.items[0].content[0].text, /slash_command/);
  assert.doesNotMatch(update.items[0].content[0].text, /first speech/);
  assert.equal(all.at(-1).params.threadId, 'saved');
  assert.equal(all.at(-1).params.input[0].text, 'first speech');
});

async function voicePrefillFixture(t: TestContext) {
  const app = codexAppServer(t);
  Object.assign(process.env, { VOICE_ENABLED: '1', CODEX_VOICE_PREFILL: '1' });
  await writeSessionFile(app.file, { threadId: 'saved' });
  const mark = (name: string, value = '') => fs.writeFileSync(path.join(app.context.workspaceDir, name), value);
  const latest = (status: string, age: number) =>
    mark('latest', JSON.stringify({ id: 'last-turn', status, completedAt: Math.floor(Date.now() / 1000) - age }));
  latest('completed', 600);
  return { ...app, latest, mark };
}

test('Codex samples only an idle saved conversation and never adds the prefill to history', async t => {
  const { provider, options, file, records, failures, onTool } = await voicePrefillFixture(t);
  const original = fs.readFileSync(file);
  const speaker = new AbortController();
  await provider.warmVoice(speaker.signal, options);
  const all = records();
  assert.deepEqual(all.map(r => r.method), ['initialize', 'initialized', 'account/read', 'thread/resume', 'thread/sample']);
  assert.equal(all[0].params.capabilities.experimentalApi, true);
  assert.deepEqual(all[3].params.initialTurnsPage, { limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
  const sample = all[4].params;
  assert.equal(sample.threadId, 'saved');
  assert.equal(sample.expectedTurnId, 'last-turn');
  assert.equal(sample.model, options.model);
  assert.equal(sample.effort, options.reasoningEffort);
  assert.equal(sample.interruptOnCancel, true);
  assert.equal(onTool.mock.callCount(), 0);
  assert.equal(failures.mock.callCount(), 0);
  assert.deepEqual(fs.readFileSync(file), original);
  speaker.abort();
  await provider.warmVoice(new AbortController().signal, options);
  assert.equal(records().filter(r => r.method === 'thread/sample').length, 1);
  await provider.sendPrompt('first voice', options);
  assert.deepEqual(records().filter(r => r.method === 'turn/start').map(r => r.params.input[0].text), ['first voice']);
});

test('Codex retries only the locked resume and keeps a freshly configured prefilled server', async t => {
  const { provider, options, file, mark, records } = await voicePrefillFixture(t);
  await writeSessionFile(file, { threadId: 'saved', instructionsHash: 'old instructions' });
  mark('lock-once');
  await provider.warmVoice(new AbortController().signal, options);
  await provider.sendPrompt('only once', options);
  const all = records();
  assert.equal(new Set(all.map(r => r.pid)).size, 1);
  assert.deepEqual(all.filter(r => r.method.startsWith('thread/') || r.method.startsWith('turn/')).map(r => r.method),
    ['thread/resume', 'thread/resume', 'thread/sample', 'thread/inject_items', 'turn/start']);
  assert.equal(all.at(-1).params.threadId, 'saved');
});

test('Codex skips recent, unfinished, missing and empty histories, and tolerates unsupported sampling', async t => {
  const { provider, options, file, records, latest, mark } = await voicePrefillFixture(t);
  const join = async () => {
    const speaker = new AbortController();
    await provider.warmVoice(speaker.signal, options);
    speaker.abort();
  };
  latest('completed', 20);
  await join();
  latest('inProgress', 600);
  await join();
  await writeSessionFile(file, { threadId: 'missing' });
  await join();
  await fs.promises.unlink(file);
  await join();
  assert.equal(records().some(r => r.method === 'thread/sample' || r.method === 'thread/start'), false);
  await writeSessionFile(file, { threadId: 'saved' });
  latest('completed', 600);
  mark('unsupported');
  await provider.warmVoice(new AbortController().signal, options);
  const sample = records().at(-1);
  assert.equal(sample.method, 'thread/sample');
  await provider.sendPrompt('real speech', options);
  assert.equal(records().at(-1).pid, sample.pid);
  assert.deepEqual(records().filter(r => r.method === 'turn/start').map(r => r.params.input[0].text), ['real speech']);
});

for (const late of [false, true]) {
  test('speech takes over the same Codex connection during prefill, cancel receipt: ' + late, { timeout: 10_000 }, async t => {
    const { provider, options, calls, records, mark } = await voicePrefillFixture(t);
    mark('stall');
    if (late) mark('late');
    const pending = provider.warmVoice(new AbortController().signal, options);
    while (!fs.existsSync(calls) || !fs.readFileSync(calls, 'utf8').includes('"thread/sample"')) {
      await setTimeout(10, undefined, { signal: t.signal });
    }
    await provider.sendPrompt('actual speech', options);
    await pending;
    await provider.sendPrompt('second', options);
    const all = records();
    assert.equal(new Set(all.map(r => r.pid)).size, 1);
    const sample = all.find(r => r.method === 'thread/sample');
    assert.deepEqual(all.find(r => r.method === 'thread/sample/cancel').params, { requestId: sample.id });
    assert.deepEqual(all.filter(r => r.method === 'turn/start').map(r => r.params.input[0].text), ['actual speech', 'second']);
  });
}

test('an existing Codex connection skips fresh joins and can prefill again after idle time', async t => {
  const { provider, options, records, mark } = await voicePrefillFixture(t);
  await provider.sendPrompt('chat', options);
  await provider.warmVoice(new AbortController().signal, options);
  assert.equal(records().some(r => r.method === 'thread/sample'), false);
  const later = Date.now() + 310_000;
  t.mock.method(Date, 'now', () => later);
  mark('stall');
  const leave = new AbortController();
  const pending = provider.warmVoice(leave.signal, options);
  leave.abort();
  await pending;
  await provider.sendPrompt('chat after leaving voice', options);
  const all = records();
  assert.equal(new Set(all.map(r => r.pid)).size, 1);
  const first = all.find(r => r.method === 'turn/start');
  assert.equal(all.find(r => r.method === 'thread/sample').params.expectedTurnId, 'turn-' + first.id);
  assert.equal(all.filter(r => r.method === 'thread/sample/cancel').length, 1);
});

test('Codex refreshes only changed developer instructions on the same thread and remembers the update', async t => {
  const { context, provider, options, file, records } = codexAppServer(t);
  process.env.VOICE_ENABLED = '1';
  process.env.CODEX_CONFIG_JSON = JSON.stringify({ developer_instructions: 'Keep the operator instructions.' });
  const write = (name: string, text: string) => fs.writeFileSync(path.join(context.workspaceDir, name), text);
  write('personality.md', '元の口調');
  write('AGENTS.md', '## 会話の方針\n好み\n## 運用\n業務');
  await provider.sendPrompt('first input', options);
  write('AGENTS.md', '## 会話の方針\n好み\n## 運用\n別の業務');
  await provider.sendPrompt('second input', options);
  const opened = records().find(r => r.method === 'thread/start').params.config;
  assert.match(opened.developer_instructions, /Keep the operator instructions\./);
  assert.match(opened.developer_instructions, /元の口調/);
  assert.match(opened.developer_instructions, /Irodori-TTS v5/);
  assert.doesNotMatch(opened.developer_instructions, /first input|業務/);
  assert.equal(records().filter(r => r.method === 'thread/inject_items').length, 0);
  write('personality.md', '現在の口調');
  await provider.sendPrompt('third input', options);
  await provider.sendPrompt('fourth input', options);
  provider.dispose();
  const next = new CodexCodeProvider(context);
  t.after(() => next.dispose());
  await next.sendPrompt('resumed input', options);
  const injections = records().filter(r => r.method === 'thread/inject_items');
  assert.equal(injections.length, 1);
  assert.equal(injections[0].params.threadId, 'saved');
  const text = injections[0].params.items[0].content[0].text;
  assert.match(text, /現在の口調/);
  assert.doesNotMatch(text, /元の口調|third input/);
  assert.equal(records().filter(r => r.method === 'thread/start').length, 1);
  assert.deepEqual(records().filter(r => r.method === 'turn/start').map(r => r.params.input[0].text),
    ['first input', 'second input', 'third input', 'fourth input', 'resumed input']);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /口調|好み|input|slash_command/);
});

test('Discord voice joins warm the configured Codex conversation once and release it on leave', async t => {
  const { records } = codexAppServer(t);
  Object.assign(process.env, {
    AGENT_PROVIDER: 'codex', AGENT_MODEL: 'test', AGENT_REASONING_EFFORT: 'low', SESSION_SCOPE: 'global',
    VOICE_ENABLED: '1', DISCORD_BOT_TOKEN: 'mock', GROWTH_ENABLED: '0', ENABLE_SCHEDULE_TOOLS: '0',
  });
  await writeSessionFile(sessionFile('codex-threads', 'test_global'), { threadId: 'saved' });
  const { DiscordBot } = await import('../src/discord/bot.js');
  const bot = new DiscordBot();
  bot.discord.login = async () => 'mock';
  try {
    await bot.start();
    const voice = bot['voice']!;
    const speaker = new AbortController();
    await voice['warmup']!('2', '3', '4', speaker.signal);
    await voice['warmup']!('2', '3', '5', new AbortController().signal);
    assert.deepEqual(records().map(r => r.method), ['initialize', 'initialized', 'account/read', 'thread/resume']);
    const first = records().at(-1);
    assert.equal(first.params.threadId, 'saved');
    assert.equal(first.params.model, 'test');
    assert.equal(first.params.config.model_reasoning_effort, 'low');
    speaker.abort();
    await voice['warmup']!('2', '3', '4', new AbortController().signal);
    assert.notEqual(records().at(-1).pid, first.pid);
  } finally {
    await bot.shutdown();
  }
});

test('Codex voice warmup skips SDK-only configurations and defers new threads until real speech', async t => {
  const { context, provider, file, options, calls, records } = codexAppServer(t);
  const warm = () => provider.warmVoice(new AbortController().signal, options);
  process.env.CODEX_BASE_URL = 'https://custom.invalid/v1';
  await warm();
  delete process.env.CODEX_BASE_URL;
  process.env.CODEX_APPROVAL_POLICY = 'on-failure';
  await warm();
  delete process.env.CODEX_APPROVAL_POLICY;
  await provider.warmVoice(AbortSignal.abort(), options);
  context.messenger.activeRequest = {} as Messenger['activeRequest'];
  await warm();
  context.messenger.activeRequest = undefined;
  assert.equal(fs.existsSync(calls), false);

  await warm();
  assert.deepEqual(records().map(r => r.method), ['initialize', 'initialized', 'account/read']);
  assert.equal(fs.existsSync(file), false);
  await provider.sendPrompt('first speech', options);
  assert.deepEqual(records().slice(3).map(r => r.method), ['account/read', 'thread/start', 'turn/start']);
  assert.equal((await readSessionFile(file, 'threadId'))?.id, 'saved');
});

test('Codex leaves stale thread recovery to the first real prompt', async t => {
  const { provider, file, options, records } = codexAppServer(t);
  await writeSessionFile(file, { threadId: 'missing' });
  await provider.warmVoice(new AbortController().signal, options);
  assert.deepEqual(records().map(r => r.method), ['initialize', 'initialized', 'account/read', 'thread/resume']);
  assert.equal((await readSessionFile(file, 'threadId'))?.id, 'missing');
  await provider.sendPrompt('first speech', options);
  assert.deepEqual(records().slice(-2).map(r => r.method), ['thread/start', 'turn/start']);
  assert.equal((await readSessionFile(file, 'threadId'))?.id, 'saved');
});

for (const cancel of ['leaving voice', 'incoming speech']) {
  test('a blocked Codex voice warmup is cancelled by ' + cancel, { timeout: 10_000 }, async t => {
    const { context, provider, file, options, records } = codexAppServer(t);
    await writeSessionFile(file, { threadId: 'saved' });
    const controller = new AbortController();
    const block = path.join(context.workspaceDir, 'block-once');
    fs.writeFileSync(block, '');
    const pending = provider.warmVoice(controller.signal, options);
    const blocked = async () => {
      while (fs.existsSync(block)) await setTimeout(10, undefined, { signal: t.signal });
    };
    await Promise.race([blocked(), pending.then(() => assert.fail('Warmup ended before thread/resume'))]);
    if (cancel === 'leaving voice') {
      controller.abort();
      await pending;
    }
    await provider.sendPrompt('real speech', options);
    await pending;
    const all = records();
    assert.equal(new Set(all.map(r => r.pid)).size, 2);
    assert.deepEqual(all.filter(r => r.method === 'turn/start').map(r => r.params.input[0].text), ['real speech']);
    assert.equal(all.at(-1).params.threadId, 'saved');
  });
}
