import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import type { RequestCounter } from '../src/core/counter.js';
import type { Messenger } from '../src/core/messenger.js';
import type { ActiveRequest } from '../src/core/queue_state.js';
import type { BaseAgent } from '../src/providers/base_agent.js';
import { McpAgent } from '../src/providers/mcp_agent.js';
import { ClaudeAgent } from '../src/providers/claude_agent.js';
import { ClaudeCodeProvider } from '../src/providers/claude.js';
import { CodexCodeProvider } from '../src/providers/codex.js';
import { CodexAgent } from '../src/providers/codex_agent.js';
import { CopilotAgent } from '../src/providers/copilot_agent.js';
import { AntigravityAgent } from '../src/providers/antigravity_agent.js';
import { GenericAcpAgent } from '../src/providers/acp_generic_agent.js';

test('Copilot asks for one missing chat delivery without repeating actions or breaking voice silence', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-delivery-'));
  const messenger = { channelId: '2', dispose() {} } as Messenger;
  const agent = new CopilotAgent(messenger, root, 'test', {} as RequestCounter, undefined, 'chat');
  t.after(async () => {
    await agent.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { config: { hooks } } = await agent['provider']['buildSessionConfig']();
  const turn = (fields: Partial<ActiveRequest> = {}) => messenger.activeRequest = {
    channelId: '2', requesterId: '3', model: 'test', queue: [], meter: { sent: 0, sentMessages() {} }, ...fields,
  };
  const context = { sessionId: 'chat', timestamp: new Date(), workingDirectory: root };
  const stop = (stopHookActive = false, stopReason = 'end_turn') =>
    hooks.onAgentStop!({ ...context, stopHookActive, stopReason }, context);
  const tool = (toolName: string) => hooks.onPreToolUse!({ ...context, toolName, toolArgs: {} }, context);

  assert.equal(await stop(), undefined);
  turn();
  assert.equal(await stop(true), undefined);
  assert.equal(await stop(false, 'aborted'), undefined);
  assert.equal(await tool('run_func'), undefined);
  const reminder = await stop();
  assert.ok(reminder && reminder.decision === 'block');
  assert.match(reminder.reason!, /send_message.*channelId.*messageId/);
  assert.equal(await stop(), undefined);
  assert.equal((await tool('run_func'))?.permissionDecision, 'deny');
  assert.equal(await tool('send_message'), undefined);
  assert.equal((await tool('send_message'))?.permissionDecision, 'deny');
  assert.equal(await stop(true), undefined);

  // The same SDK session can serve another channel, a voice turn or a job.
  for (const fields of [
    { kind: 'voice' }, { kind: 'command' }, { kind: 'schedule' }, { kind: 'draft' },
    { requesterId: undefined }, { signal: AbortSignal.abort() }, { toolStarted: true }, { toolFailed: true },
    { questionAsked: true }, { sendFailed: true }, { partialSend: true }, { deferred: true },
    { delivery: { count: 1, finished: Promise.withResolvers<void>() } },
    { reacted: true }, { discordActionCompleted: true }, { voiceQueued: true },
    { meter: { sent: 1, sentMessages() {} } },
  ] satisfies Partial<ActiveRequest>[]) {
    turn(fields);
    assert.equal(await stop(), undefined);
    assert.equal(await tool('run_func'), undefined);
  }
  const next = turn({ channelId: '4' });
  assert.equal((await stop())?.decision, 'block');
  next.deferred = true;
  assert.equal((await tool('send_message'))?.permissionDecision, 'deny');
});

test('Claude and Codex apply the policy and session override at the SDK boundary', async t => {
  const original = process.env;
  process.env = {};
  t.after(() => { process.env = original; });
  const messenger = { clearStatus() {}, stopTyping() {} } as Messenger;
  const context = { messenger, channelId: '2', workspaceDir: os.tmpdir(), sessionKey: 'chat' };
  const claude = new ClaudeCodeProvider(context);
  const codex = new CodexCodeProvider(context);
  t.after(() => { claude.dispose(); codex.dispose(); });
  const efforts: (string | undefined)[] = [];
  claude['runTurn'] = async (_prompt, _options, _model, effort) => { efforts.push(effort); };
  process.env.AGENT_REASONING_EFFORT = ' HIGH ';
  for (const reasoningEffort of [undefined, 'low', ''] as const) {
    const options = { reasoningEffort };
    await claude.sendPrompt('test', options);
    assert.equal(codex['buildThreadOptions'](options).modelReasoningEffort, reasoningEffort || 'high');
  }
  process.env.AGENT_REASONING_EFFORT = 'minimal';
  await claude.sendPrompt('test');
  assert.deepEqual(efforts, ['high', 'low', 'high', undefined]);
  assert.equal(codex['buildThreadOptions'](undefined).modelReasoningEffort, 'minimal');
});

test('Claude retries a rejected model only before any tool, delivery or correction', async () => {
  const messenger = { clearStatus() {}, stopTyping() {} } as Messenger;
  const provider = new ClaudeCodeProvider({ messenger, channelId: '2', workspaceDir: os.tmpdir(), sessionKey: 'chat' });
  const rejected = new Error('Issue with the selected model');
  async function run(fields: Partial<ActiveRequest>, allowFallback = false) {
    const models: (string | undefined)[] = [];
    const request: ActiveRequest = { channelId: '2', model: 'selected', queue: [], meter: { sent: 0, sentMessages() {} } };
    messenger.activeRequest = request;
    // Keep the real fallback in sendPrompt, replacing only the SDK turn.
    provider['runTurn'] = async (_prompt, _options, model) => {
      models.push(model);
      if (model) {
        Object.assign(request, fields);
        throw rejected;
      }
    };
    const result = provider.sendPrompt('test', { model: 'selected' });
    if (allowFallback) await result;
    else await assert.rejects(result, rejected);
    assert.deepEqual(models, allowFallback ? ['selected', undefined] : ['selected']);
  }

  await run({}, true);
  await run({ toolStarted: true, meter: { sent: 1, sentMessages() {} } });
  await run({ toolStarted: true });
  await run({ toolFailed: true });
  await run({ meter: { sent: 1, sentMessages() {} } });
  await run({ delivery: { count: 1, finished: Promise.withResolvers<void>() } });
  await run({ partialSend: true });
  await run({ sendFailed: true });
  await run({ questionAsked: true });
  await run({ inputSteered: true });
  await run({ pendingSteerDrafts: [] });
  await run({ signal: AbortSignal.abort() });
});

for (const Agent of [CopilotAgent, ClaudeAgent, CodexAgent, AntigravityAgent, GenericAcpAgent]) {
  test(Agent.name + ' checks delivery and never retries after observable effects', async t => {
    const original = process.env;
    process.env = { ENABLE_FUNCTION_TOOLS: '0', ENABLE_SCHEDULE_TOOLS: '0' };
    t.after(() => { process.env = original; });
    const errors: string[] = [];
    const messenger = {
      channelId: '2', async startTyping() {}, stopTyping() {}, setStatus() {}, clearStatus() {}, setIdle() {}, dispose() {},
      async sendError(text: string) { errors.push(text); },
    } as unknown as Messenger;
    const counter = {
      startRequest() { return { sent: 0, sentMessages(n = 1) { this.sent += n; } }; },
    } as unknown as RequestCounter;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-delivery-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agent: BaseAgent = new Agent(messenger, root, 'model', counter, undefined, 'chat');
    const provider = agent['provider'];
    // Never launch an SDK, even if a regression causes another attempt.
    if (agent instanceof McpAgent) agent['spawnProvider'] = () => provider;
    provider.dispose = () => {};
    t.after(() => agent.dispose());

    async function run(simulate: (request: ActiveRequest) => void, succeeded: boolean, spoken = false) {
      const failures: string[] = [];
      const voice = { signal: new AbortController().signal, speak: t.mock.fn(), silent: t.mock.fn(), failed: t.mock.fn() };
      errors.length = 0;
      const attempts: ActiveRequest[] = [];
      provider.sendPrompt = async () => {
        const request = messenger.activeRequest!;
        attempts.push(request);
        simulate(request);
      };
      await agent.processMessage({
        id: '1', channelId: '2', requesterId: '3', author: 'person', content: 'message',
        ...(spoken && { kind: 'voice' as const, voice }),
        growth: { hints: [], failure: reason => failures.push(reason) },
      }, []);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].signal?.aborted, true);
      assert.equal(messenger.activeRequest, undefined);
      assert.equal(errors.length, succeeded || spoken ? 0 : 1);
      assert.deepEqual(failures, succeeded ? [] : ['provider']);
      assert.equal(voice.failed.mock.callCount(), spoken && !succeeded ? 1 : 0);
      return { voice, request: attempts[0] };
    }

    const disconnected = () => { throw new Error('Connection is closed'); };
    await run(() => {}, false);
    const quiet = await run(() => {}, true, true);
    assert.equal(quiet.voice.silent.mock.callCount(), 1);
    assert.equal(quiet.voice.speak.mock.callCount(), 0);
    assert.equal(quiet.request.meter.sent, 0);
    const queued = await run(request => { request.voiceQueued = true; disconnected(); }, true, true);
    assert.equal(queued.voice.silent.mock.callCount(), 0);
    assert.equal(queued.request.meter.sent, 0);
    const failed = await run(request => { request.sendFailed = true; }, false, true);
    assert.equal(failed.voice.silent.mock.callCount(), 0);
    await run(() => { provider['markToolStarted'](); disconnected(); }, false, true);
    await run(request => { request.meter.sentMessages(); disconnected(); }, true);
    await run(request => { request.reacted = true; disconnected(); }, true);
    await run(request => { request.discordActionCompleted = true; disconnected(); }, true);
    await run(request => { request.reacted = request.sendFailed = true; }, false);
    await run(request => { request.deferred = true; disconnected(); }, true);
    await run(request => { request.questionAsked = true; }, true);
    await run(request => { request.questionAsked = true; disconnected(); }, false);
    await run(request => { request.inputSteered = true; disconnected(); }, false);
    await run(request => { request.sendFailed = true; disconnected(); }, false);
    await run(request => { request.meter.sentMessages(); request.partialSend = request.sendFailed = true; }, false);
    assert.match(errors[0], /一部/);
    await run(() => { provider['markToolStarted'](); disconnected(); }, false);

    // A transient failure with no observable effects is still eligible for retry.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    errors.length = 0;
    let attempts = 0;
    provider.sendPrompt = async () => {
      if (++attempts === 1) throw new Error('No tool output found for function call');
      messenger.activeRequest!.meter.sentMessages();
    };
    const pending = agent.processMessage({ id: '2', channelId: '2', requesterId: '3', author: 'person', content: 'retry' }, []);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, 1);
    t.mock.timers.tick(2_000);
    await pending;
    assert.equal(attempts, 2);
    assert.deepEqual(errors, []);
  });
}
