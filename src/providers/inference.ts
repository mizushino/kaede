import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CopilotClientManager } from '../core/client.js';
import type { AcpSpawnConfig } from './acp.js';

interface Inference {
  model?: string;
  system: string;
  input: string;
  signal: AbortSignal;
  usage?(input?: number, output?: number): void;
}

// A disposable turn using the normal provider login, without the chat
// workspace, conversation history, Discord tools or permission prompts.
export async function inferText(env: NodeJS.ProcessEnv, options: Inference) {
  options.signal.throwIfAborted();
  return withInferenceWorkspace(env, (cliEnv, cwd) => requestProvider(cliEnv, cwd, options));
}

export async function withInferenceWorkspace<T>(env: NodeJS.ProcessEnv,
  run: (cliEnv: Record<string, string>, cwd: string) => Promise<T>) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'kaede-inference-'));
  try {
    const cliEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined && key !== 'DISCORD_BOT_TOKEN' && key !== 'GH_TOKEN' &&
          !key.startsWith('GROWTH_') && !key.startsWith('VOICE_')) cliEnv[key] = value;
    }
    return await run(cliEnv, cwd);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}

async function requestProvider(
  env: Record<string, string>, cwd: string, { model, system, input, signal, usage }: Inference,
): Promise<string> {
  signal.throwIfAborted();
  const prompt = system + '\n\nInput JSON:\n' + input;
  const provider = env.AGENT_PROVIDER?.trim().toLowerCase() || 'copilot';
  switch (provider) {
    case 'copilot': {
      const { copilotProviderConfig } = await import('./copilot.js');
      if (model) env.COPILOT_MODEL = model;
      const manager = new CopilotClientManager(env, cwd);
      try {
        const client = await manager.getClient();
        const session = await client.createSession({
          model, workingDirectory: cwd, provider: copilotProviderConfig(env),
          enableConfigDiscovery: false, availableTools: [], tools: [],
          onPermissionRequest: () => ({ kind: 'reject', feedback: 'Tools are disabled for this session' }),
          systemMessage: { mode: 'replace', content: system },
        });
        const cancel = () => void session.abort().catch(() => {});
        signal.addEventListener('abort', cancel, { once: true });
        try {
          signal.throwIfAborted();
          session.on?.('assistant.usage', e => usage?.(e.data.inputTokens, e.data.outputTokens));
          const result = await session.sendAndWait({ prompt: input }, 90_000);
          return result?.data.content ?? '';
        } finally {
          signal.removeEventListener('abort', cancel);
          await session.disconnect().catch(() => {});
          await client.deleteSession(session.sessionId).catch(() => {});
        }
      } finally {
        await manager.shutdown();
      }
    }
    case 'claude': {
      const { claudeLaunchOptions } = await import('./claude.js');
      const { query } = await import('@anthropic-ai/claude-agent-sdk');
      const abortController = new AbortController();
      const abort = () => abortController.abort();
      signal.addEventListener('abort', abort, { once: true });
      try {
        signal.throwIfAborted();
        const stream = query({ prompt: input, options: {
          cwd, model, systemPrompt: system, abortController, maxTurns: 1,
          ...claudeLaunchOptions(env, undefined, cwd), persistSession: false,
          permissionMode: 'dontAsk', tools: [], mcpServers: {}, strictMcpConfig: true,
        } });
        for await (const message of stream) {
          if (message.type === 'result') {
            usage?.(message.usage?.input_tokens, message.usage?.output_tokens);
            if (message.subtype === 'success') return message.result;
          }
        }
        throw new Error('Incomplete Claude response');
      } finally {
        signal.removeEventListener('abort', abort);
      }
    }
    case 'codex': {
      const { codexAuthOptions, codexExtraConfig } = await import('./codex.js');
      const { Codex } = await import('@openai/codex-sdk');
      const endpoint = codexExtraConfig(env, 'inference');
      const auth = { env, ...codexAuthOptions(env, cwd) };
      const { CodexAppServer, usesCustomCodexEndpoint } = await import('./codex_app_server.js');
      if (!usesCustomCodexEndpoint(env, endpoint)) {
        const server = new CodexAppServer(auth, cwd, true);
        const cancel = () => server.close(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        try {
          signal.throwIfAborted();
          if (await server.supportsActiveAccount()) {
            let response = '';
            for await (const event of server.events(prompt, null, {
              workingDirectory: cwd, model, sandboxMode: 'read-only', approvalPolicy: 'never',
              networkAccessEnabled: false, webSearchMode: 'disabled',
            }, undefined, true)) {
              if (event.type === 'item.completed' && event.item.type === 'agent_message') response = event.item.text;
              if (event.type === 'turn.completed') usage?.(event.usage.input_tokens, event.usage.output_tokens);
            }
            return response;
          }
        } finally {
          signal.removeEventListener('abort', cancel);
          server.close();
        }
      }
      const client = new Codex({
        ...auth,
        config: {
          ...endpoint,
          features: { shell_tool: false }, history: { persistence: 'none' },
        },
        configOverrides: ['mcp_servers={}'],
      });
      const thread = client.startThread({
        workingDirectory: cwd, model, sandboxMode: 'read-only', skipGitRepoCheck: true,
        approvalPolicy: 'never', networkAccessEnabled: false, webSearchMode: 'disabled',
      });
      const turn = await thread.run(prompt, { signal });
      usage?.(turn.usage?.input_tokens, turn.usage?.output_tokens);
      return turn.finalResponse;
    }
    case 'acp':
    case 'antigravity': {
      const { requestAcpText, IncompleteAcpResponse } = await import('./acp.js');
      let config: AcpSpawnConfig;
      if (provider === 'antigravity') {
        const { resolveAntigravityCommand, buildAntigravityArgs } = await import('./antigravity.js');
        config = { command: resolveAntigravityCommand(env), args: buildAntigravityArgs(env), env, cwd };
      } else {
        const { resolveCommand, buildArgs, collectAcpEnv } = await import('./acp_generic.js');
        const command = resolveCommand(env);
        config = {
          command: /[\\/]/.test(command) ? path.resolve(command) : command,
          args: buildArgs(env), env: { ...env, ...collectAcpEnv(env) }, cwd,
        };
      }
      try {
        return await requestAcpText(config, prompt, model, signal);
      } catch (error) {
        if (!(error instanceof IncompleteAcpResponse)) throw error;
        const { PermanentFailure } = await import('../growth/control.js');
        throw new PermanentFailure('Growth inference failed');
      }
    }
    default: throw new Error('Unsupported AGENT_PROVIDER');
  }
}
