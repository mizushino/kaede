import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import * as acp from '@agentclientprotocol/sdk';
import type { ChatInputCommandInteraction } from 'discord.js';
import { Bot } from '../src/core/bot.js';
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

test('Copilot never discards a conversation on resume or tool errors, and creates only missing sessions', async t => {
  let existing = true;
  const calls: string[] = [];
  const client = {
    getSessionMetadata: async (sessionId: string) => existing ? { sessionId } : undefined,
    resumeSession: async () => { calls.push('resume'); throw new Error('resume failed'); },
    deleteSession: async () => { calls.push('delete'); throw new Error('delete failed'); },
    createSession: async () => { calls.push('create'); return { on() {}, async disconnect() {} }; },
  };
  const provider = new CopilotCodeProvider({
    ...setup(t), clientManager: { getClient: async () => client }, getModel: () => 'mock',
  } as unknown as CopilotProviderContext);
  const open = () => provider['ensureSession']({}, 0);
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
    assert.equal((await readSessionFile(file, 'sessionId'))?.id, 'kept');
    error = acp.RequestError.sessionNotFound('kept');
    await open();
    assert.equal((await readSessionFile(file, 'sessionId'))?.id, 'fresh');
    provider['active'] = undefined;
    await provider.deleteSession();
    assert.equal(fs.existsSync(file), false);
  });
}
