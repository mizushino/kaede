import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as acp from '@agentclientprotocol/sdk';
import type { RequestCounter } from '../src/core/counter.js';
import type { Messenger } from '../src/core/messenger.js';
import type { PermissionConfig } from '../src/core/permissions.js';
import { type AcpProvider, listAcpModels, requestAcpText, spawnAcpConnection } from '../src/providers/acp.js';
import { GenericAcpProvider } from '../src/providers/acp_generic.js';
import { AntigravityCodeProvider } from '../src/providers/antigravity.js';
import { GenericAcpAgent } from '../src/providers/acp_generic_agent.js';
import { AntigravityAgent } from '../src/providers/antigravity_agent.js';
import { inferText } from '../src/providers/inference.js';
import { PermanentFailure } from '../src/growth/control.js';

// Run this file as a local ACP agent so the tests exercise the real stdio transport.
function startAgent() {
  const { agent, client } = acp.methods;
  const model: acp.SessionConfigOption = {
    id: 'engine', category: 'model', name: 'Model', type: 'select', currentValue: 'small',
    options: [{ group: 'test', name: 'Test', options: [
      { value: 'small', name: 'Small' }, { value: 'large', name: 'Large', description: 'Large model' },
    ] }],
  };
  let mode = 'plan';
  const cancelled = Promise.withResolvers<string>();
  return acp.agent()
    .onRequest(agent.initialize, () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true, sessionCapabilities: { additionalDirectories: {} } },
    }))
    .onRequest(agent.session.load, ({ params }) => {
      assert.equal(params.sessionId, 'saved');
      assert.deepEqual(params.additionalDirectories ?? [], []);
      assert.equal(params.mcpServers[0]?.name, 'discord');
      return { configOptions: [model] };
    })
    .onNotification(agent.session.cancel, ({ params }) => cancelled.resolve(params.sessionId))
    .onRequest(agent.session.new, () => ({
      sessionId: 'test-session', configOptions: [model],
      modes: {
        currentModeId: mode,
        availableModes: [{ id: 'plan', name: 'Plan' }, { id: 'default', name: 'Default' }],
      },
    }))
    .onRequest(agent.session.setMode, ({ params }) => {
      mode = params.modeId;
      return {};
    })
    .onRequest(agent.session.setConfigOption, ({ params }) => {
      assert.equal(params.configId, model.id);
      assert.equal(params.value, 'large');
      model.currentValue = params.value;
      return { configOptions: [model] };
    })
    .onRequest(agent.session.prompt, async ({ params, client: peer }) => {
      const { sessionId } = params;
      if (sessionId === 'saved') {
        assert.equal(mode, 'plan');
        await peer.notify(client.session.update, { sessionId, update: { sessionUpdate: 'plan', entries: [] } });
        assert.equal(await cancelled.promise, sessionId);
        return { stopReason: 'cancelled' };
      }
      assert.equal(sessionId, 'test-session');
      assert.equal(model.currentValue, 'large');
      if (process.argv[3] === '--refuse') return { stopReason: 'refusal' };
      if (params.prompt[0].type === 'text' && params.prompt[0].text === 'single turn') {
        await peer.notify(client.session.update, {
          sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: model.currentValue } },
        });
        return { stopReason: 'end_turn' };
      }
      assert.equal(mode, 'default');
      const permission = await peer.request(client.session.requestPermission, {
        sessionId, toolCall: { toolCallId: '1', kind: 'edit' },
        options: [
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          { optionId: 'ok', name: 'Allow', kind: 'allow_once' },
        ],
      });
      assert.deepEqual(permission.outcome, { outcome: 'selected', optionId: 'ok' });
      const file = path.resolve('probe.txt');
      await peer.request(client.fs.writeTextFile, { sessionId, path: file, content: 'hello' });
      const read = await peer.request(client.fs.readTextFile, { sessionId, path: file });
      assert.equal(read.content, 'hello');
      await peer.notify(client.session.update, {
        sessionId, update: { sessionUpdate: 'usage_update', used: 25, size: 200 },
      });
      // Some existing agents also return a per-turn count. It must not replace context usage.
      return { stopReason: 'end_turn', usage: { totalTokens: 100 } };
    })
    .connect(acp.ndJsonStream(
      Writable.toWeb(process.stdout),
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    ));
}

if (process.argv[2] === '--stdio') {
  // Bound the test even if the client stops answering a request.
  setTimeout(() => process.exit(1), 10_000).unref();
  await startAgent().closed;
} else {
  const args = ['--import', import.meta.resolve('tsx'), fileURLToPath(import.meta.url), '--stdio'];

  test('ACP model discovery flattens grouped options selected by category', async () => {
    const models = await listAcpModels({ command: process.execPath, args, env: {}, cwd: tmpdir() });
    assert.deepEqual(models, [
      { id: 'small', displayName: 'Small', description: '' },
      { id: 'large', displayName: 'Large', description: 'Large model' },
    ]);
  });

  test('ACP disposable inference uses the advertised model selector ID', async () => {
    const config = { command: process.execPath, args, env: {}, cwd: tmpdir() };
    assert.equal(await requestAcpText(config, 'single turn', 'large'), 'large');
  });

  test('ACP disposable inference treats a refusal as a permanent failure', async () => {
    const env = { AGENT_PROVIDER: 'acp', ACP_COMMAND: process.execPath, ACP_ARGS: [...args, '--refuse'].join(' ') };
    await assert.rejects(inferText(env, {
      model: 'large', system: 'test', input: 'test', signal: AbortSignal.timeout(10_000),
    }), PermanentFailure);
  });

  for (const Agent of [GenericAcpAgent, AntigravityAgent]) {
    test(Agent.name + ' preserves receipts and never retries a refused or truncated turn', { timeout: 3000 }, async t => {
      const messenger = {
        channelId: 'room', setStatus() {}, clearStatus() {}, startTyping() {}, stopTyping() {}, setIdle() {}, dispose() {},
      } as unknown as Messenger;
      const counter = { startRequest: () => ({ sent: 0, sentMessages() { this.sent++; } }) } as unknown as RequestCounter;
      const agent = new Agent(messenger, tmpdir(), 'large', counter, undefined, 'test');
      const provider = agent['provider'] as AcpProvider;
      t.after(() => agent.dispose());
      agent['buildPrompt'] = () => 'test';
      agent['spawnProvider'] = () => assert.fail('a completed request should keep its connection');
      provider['sessionId'] = 'test';
      provider['currentModelId'] = 'large';
      provider['getApprovalMode'] = () => '';
      const run = async (stopReason: acp.StopReason, receipt: 'none' | 'voice' | 'chat') => {
        const failures: string[] = [];
        const voice = { signal: new AbortController().signal, speak: t.mock.fn(), failed: t.mock.fn(), silent: t.mock.fn() };
        const request = t.mock.fn(async () => {
          if (receipt === 'voice') messenger.activeRequest!.voiceQueued = true;
          if (receipt === 'chat') messenger.activeRequest!.meter.sentMessages();
          return { stopReason };
        });
        provider['ensureConnection'] = async () => ({
          connection: { agent: { request } }, capabilities: {},
        } as unknown as Awaited<ReturnType<typeof provider['ensureConnection']>>);
        await agent.processMessage({
          channelId: 'room', requesterId: 'user', author: 'person', id: '1', content: 'test',
          ...(receipt === 'chat' ? {} : { kind: 'voice', voice }),
          growth: { hints: [], failure: reason => failures.push(reason) },
        }, []);
        const failed = receipt === 'none' && stopReason !== 'end_turn';
        assert.equal(request.mock.callCount(), 1);
        assert.equal(voice.failed.mock.callCount(), failed ? 1 : 0);
        assert.equal(voice.silent.mock.callCount(), receipt === 'none' && !failed ? 1 : 0);
        assert.deepEqual(failures, failed ? ['provider'] : []);
      };
      await run('end_turn', 'none');
      for (const reason of ['max_tokens', 'max_turn_requests', 'refusal'] as const) {
        await run(reason, 'none');
        await run(reason, 'voice');
        await run(reason, 'chat');
      }
    });
  }

  for (const Provider of [GenericAcpProvider, AntigravityCodeProvider]) {
    test(Provider.name + ' keeps the active model in sync with session notifications and replies', async () => {
      const provider: AcpProvider = new Provider({
        workspaceDir: tmpdir(), messenger: {} as Messenger, channelId: 'test', sessionKey: 'test',
      });
      const saved: string[] = [];
      const changes: acp.SetSessionConfigOptionRequest[] = [];
      const selector = (currentValue: string, id = 'engine'): acp.SessionConfigOption => ({
        id, type: 'select', name: 'Model', category: 'model', currentValue, options: [],
      });
      const agent = {
        request: async (method: unknown, params: acp.SetSessionConfigOptionRequest) => {
          assert.equal(method, acp.methods.agent.session.setConfigOption);
          changes.push(params);
          return { configOptions: [selector('canonical', 'updated-id')] };
        },
      } as unknown as acp.ClientContext;
      provider['persistSessionState'] = async () => { saved.push(provider['currentModelId']); };
      provider['getApprovalMode'] = () => '';
      provider['sessionId'] = 'active';
      provider['applySessionMetadata']({ configOptions: [{ ...selector('small', 'model'), category: undefined }] }, 'saved');
      const select = (model: string) => provider['applySessionOptions'](agent, { model });
      const notify = (sessionId: string) => provider.sessionUpdate({
        sessionId, update: { sessionUpdate: 'config_option_update', configOptions: [selector('large', 'new-id')] },
      });
      await provider.sessionUpdate({ sessionId: 'active', update: { sessionUpdate: 'usage_update', used: 1, size: 2 } });
      await notify('other');
      await select('small');
      assert.equal(changes.length, 0);
      assert.equal(saved.length, 0);

      await notify('active');
      assert.equal((await provider.getContextUsage())?.model, 'large');
      await select('small');
      assert.deepEqual(changes, [{ sessionId: 'active', configId: 'new-id', value: 'small' }]);
      assert.equal((await provider.getContextUsage())?.model, 'canonical');
      assert.deepEqual(saved, ['large', 'canonical']);
      await select('canonical');
      assert.equal(changes.length, 1);
      await select('large');
      assert.equal(changes[1].configId, 'updated-id');
    });
  }

  test('missing ACP binary fails during initialization', async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kaede-missing-cli-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await assert.rejects(
      spawnAcpConnection({
        async requestPermission() { return { outcome: { outcome: 'cancelled' } }; },
        async sessionUpdate() {},
      }, { command: path.join(dir, 'agy'), args: [], env: {}, cwd: dir }),
      /ACP CLI not found/,
    );
  });

  for (const [Agent, stage] of [
    [GenericAcpAgent, 'new'], [AntigravityAgent, 'load'], [GenericAcpAgent, 'setMode'],
    [AntigravityAgent, 'setConfigOption'], [GenericAcpAgent, 'prompt'],
  ] as const) {
    test(Agent.name + ' releases queued chat when voice leaves during ' + stage, { timeout: 3000 }, async t => {
      const messenger = {
        channelId: 'room', setStatus() {}, clearStatus() {}, startTyping() {}, stopTyping() {}, setIdle() {}, dispose() {},
      } as unknown as Messenger;
      const counter = { startRequest: () => ({ sent: 0, sentMessages() { this.sent++; } }) } as unknown as RequestCounter;
      const agent = new Agent(messenger, tmpdir(), 'large', counter, undefined, 'test');
      const provider = agent['provider'] as AcpProvider;
      t.after(() => agent.dispose());
      agent['buildPrompt'] = items => items[0].message.content;
      agent['spawnProvider'] = () => provider;
      provider['loadPersistedSessionState'] = async () => stage === 'load' ? { sessionId: 'saved' } : null;
      provider['getApprovalMode'] = () => stage === 'setMode' ? 'plan' : '';
      provider['getMcpServers'] = () => [];
      const saved: string[] = [];
      provider['persistSessionState'] = async () => { saved.push(provider['sessionId']!); };

      // Real SDK request handling over in-memory streams. The first peer never
      // answers the selected RPC, even when sent a cancellation notification.
      const blocked = Promise.withResolvers<void>();
      const connections: acp.ClientConnection[] = [];
      const prompts: string[] = [];
      provider['ensureConnection'] = async () => {
        if (provider['active']) return provider['active'];
        const first = connections.length === 0;
        let reply: ReadableStreamDefaultController<Uint8Array>;
        const input = new ReadableStream<Uint8Array>({ start(controller) { reply = controller; } });
        const output = new WritableStream<Uint8Array>({ write(data) {
          const { id, method, params } = JSON.parse(Buffer.from(data).toString());
          if (id == null) return;
          const session = acp.methods.agent.session;
          if (first && method === session[stage]) return blocked.resolve();
          if (method === session.prompt) {
            prompts.push(params.prompt[0].text);
            messenger.activeRequest!.meter.sentMessages();
          }
          const result = method === session.new ? { sessionId: first ? 'old' : 'new' }
            : method === session.setConfigOption ? { configOptions: [] }
            : method === session.prompt ? { stopReason: 'end_turn' } : {};
          reply.enqueue(Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'));
        } });
        const connection = acp.client().connect(acp.ndJsonStream(output, input));
        connections.push(connection);
        return provider['active'] = { connection, capabilities: { loadSession: true }, child: {} as never };
      };

      const leaving = new AbortController();
      const voice = { signal: leaving.signal, speak: t.mock.fn(), failed: t.mock.fn() };
      const message = { channelId: 'room', requesterId: 'user', author: 'person' };
      const first = agent.processMessage({ ...message, id: '1', content: 'old', kind: 'voice', voice }, []);
      await blocked.promise;
      const next = agent.processMessage({ ...message, id: '2', content: 'chat' }, []);
      leaving.abort();
      await Promise.all([first, next]);
      assert.equal(connections[0].signal.aborted, true);
      assert.equal(connections.length, 2);
      assert.deepEqual(prompts, ['chat']);
      assert.equal(saved.at(-1), stage === 'load' ? 'saved' : 'new');
      assert.equal(voice.failed.mock.callCount(), 0);
    });
  }

  class TestProvider extends GenericAcpProvider {
    protected override resolveCommand() { return process.execPath; }
    protected override buildArgs() { return args; }
    protected override getProcessEnv() { return {}; }
    protected override getApprovalMode() { return 'default'; }
    protected override readonly permissionConfig: PermissionConfig = {
      approveAll: false, autoApprove: new Set(), approvalTimeoutMs: 1000,
    };
    protected override async loadPersistedSessionState() { return null; }
    protected override async persistSessionState() {}
  }

  test('ACP ignores a buffered session response if voice leaves before it is applied', async () => {
    const provider = new TestProvider({
      workspaceDir: tmpdir(), messenger: {} as Messenger, channelId: 'test', sessionKey: 'test',
    });
    const leaving = new AbortController();
    const response = Promise.withResolvers<acp.NewSessionResponse>();
    provider['getMcpServers'] = () => [];
    provider['persistSessionState'] = async () => { assert.fail('stale session must not be saved'); };
    const peer = {
      capabilities: {}, connection: { agent: { request: () => response.promise } },
    } as unknown as Parameters<typeof provider['ensureSession']>[0];
    const pending = provider['ensureSession'](peer, undefined, leaving.signal);
    response.resolve({ sessionId: 'stale' });
    leaving.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(provider['sessionId'], null);
  });

  test('ACP does not overwrite newer model state with an empty or stale response', async () => {
    const provider = new TestProvider({
      workspaceDir: tmpdir(), messenger: {} as Messenger, channelId: 'test', sessionKey: 'test',
    });
    const model = (currentValue: string): acp.SessionConfigOption => ({
      id: 'model', type: 'select', name: 'Model', currentValue, options: [],
    });
    provider['sessionId'] = 'first';
    provider['applySessionMetadata']({ configOptions: [model('small')] });
    const change = (options: acp.SessionConfigOption[]) => provider['applySessionOptions']({
      request: async () => ({ configOptions: options }),
    } as unknown as acp.ClientContext, { model: 'large' });

    const pending = change([]);
    await provider.sessionUpdate({
      sessionId: 'first', update: { sessionUpdate: 'config_option_update', configOptions: [model('actual')] },
    });
    await pending;
    assert.equal(provider['currentModelId'], 'actual');
    await change([]);
    assert.equal(provider['currentModelId'], 'large');

    provider['applySessionMetadata']({ configOptions: [model('small')] });
    const stale = change([model('large')]);
    provider['sessionId'] = 'second';
    provider['applySessionMetadata']({ configOptions: [model('other')] });
    await stale;
    assert.equal(provider['currentModelId'], 'other');
  });

  test('ACP applies session options and routes permission, file and usage callbacks', async t => {
    const workspaceDir = await mkdtemp(path.join(tmpdir(), 'kaede-acp-'));
    const requestUserInput = t.mock.fn(async () => ({ answer: 'Allow', wasFreeform: false }));
    const messenger = { requestUserInput, clearStatus() {}, stopTyping() {} } as unknown as Messenger;
    const provider = new TestProvider({ workspaceDir, messenger, channelId: 'test', sessionKey: 'test' });
    try {
      await assert.rejects(provider.writeTextFile({
        sessionId: 'test-session', path: path.resolve(workspaceDir, '.git', 'probe'), content: 'blocked',
      }), /outside the allowed workspace/);
      await provider.sendPrompt('hello', { model: 'large' });
      assert.equal(requestUserInput.mock.callCount(), 1);
      assert.equal(requestUserInput.mock.calls[0].arguments.at(-1), 'approval');
      assert.deepEqual(await provider.getContextUsage(), {
        totalTokens: 25, maxTokens: 200, percentage: 12.5, model: 'large', categories: [],
      });
    } finally {
      await provider.dispose();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  test('ACP cancels on timeout and ambiguous approval choices', async () => {
    let response = { answer: '', wasFreeform: true };
    const messenger = { async requestUserInput() { return response; } } as unknown as Messenger;
    const provider = new TestProvider({ workspaceDir: tmpdir(), messenger, channelId: 'test', sessionKey: 'test' });
    const result = await provider.requestPermission({
      sessionId: 'test', toolCall: { toolCallId: '1', kind: 'edit' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
    });
    assert.deepEqual(result.outcome, { outcome: 'cancelled' });
    response = { answer: 'Allow', wasFreeform: false };
    const ambiguous = await provider.requestPermission({
      sessionId: 'test', toolCall: { toolCallId: '2', kind: 'edit' },
      options: [
        { optionId: 'always', name: 'Allow', kind: 'allow_always' },
        { optionId: 'once', name: 'Allow', kind: 'allow_once' },
      ],
    });
    assert.deepEqual(ambiguous.outcome, { outcome: 'cancelled' });
  });

  test('Antigravity selects the ACP subcommand, resumes a session and cancels the active turn', async t => {
    const workspaceDir = await mkdtemp(path.join(tmpdir(), 'kaede-agy-'));
    const previous = process.env.ANTIGRAVITY_ARGS;
    process.env.ANTIGRAVITY_ARGS = '--sandbox';
    t.after(async () => {
      if (previous === undefined) delete process.env.ANTIGRAVITY_ARGS;
      else process.env.ANTIGRAVITY_ARGS = previous;
      await rm(workspaceDir, { recursive: true, force: true });
    });
    class TestAntigravity extends AntigravityCodeProvider {
      protected override resolveCommand() { return process.execPath; }
      protected override buildArgs() {
        assert.deepEqual(super.buildArgs(), ['acp', '--sandbox']);
        return args;
      }
      protected override getProcessEnv() { return {}; }
      protected override getApprovalMode() { return ''; }
      protected override async loadPersistedSessionState() {
        assert.equal(this.getStateSubdir(), 'antigravity-sessions');
        return { sessionId: 'saved' };
      }
      protected override async persistSessionState() { assert.fail('expected a resumed session'); }
      protected override async clearPersistedSessionState() {}
    }
    const messenger = {
      setStatus() { provider.sendToTerminal('\u0003'); },
      clearStatus() {}, stopTyping() {},
    } as unknown as Messenger;
    const provider = new TestAntigravity({ workspaceDir, messenger, channelId: 'test', sessionKey: 'test' });
    try {
      await assert.rejects(provider.sendPrompt('cancel this turn'), /antigravity prompt cancelled/);
    } finally {
      await provider.dispose();
    }
  });
}
