import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as acp from '@agentclientprotocol/sdk';
import type { Messenger } from '../src/core/messenger.js';
import type { PermissionConfig } from '../src/core/permissions.js';
import { type AcpProvider, listAcpModels, requestAcpText, spawnAcpConnection } from '../src/providers/acp.js';
import { GenericAcpProvider } from '../src/providers/acp_generic.js';
import { AntigravityCodeProvider } from '../src/providers/antigravity.js';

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
