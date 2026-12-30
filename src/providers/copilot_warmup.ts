import { randomUUID } from 'node:crypto';
import type { CopilotClient, CopilotSession, SessionConfig } from '@github/copilot-sdk';

// The SDK's ephemeral query uses a different system prompt and omits tools.
// Use a disposable copy so the model sees the same prefix as the next turn,
// without inserting anything into the user's chat or executing an action.
export async function prefillVoice(
  client: CopilotClient, source: string, config: SessionConfig, signal: AbortSignal,
) {
  if (!config.provider || signal.aborted) return;
  const existing = await client.getSessionMetadata(source);
  signal.throwIfAborted();
  const id = existing ? (await client.rpc.sessions.fork({ sessionId: source })).sessionId : randomUUID();
  if (!id || id === source) throw new Error('Invalid temporary session');
  let session: CopilotSession | undefined;
  const abort = () => { void session?.abort().catch(() => {}); };
  try {
    signal.throwIfAborted();
    const isolated: SessionConfig = {
      ...config,
      provider: { ...config.provider, maxOutputTokens: 1 },
      systemMessage: {
        mode: 'customize', content: config.systemMessage?.content,
        // The runtime includes the session directory before the conversation.
        sections: { runtime_instructions: { action: text => text.replaceAll(id, () => source) } },
      },
      tools: config.tools?.map(tool => ({ ...tool, handler: () => { throw new Error('Warmup only'); } })),
      hooks: {
        onPreToolUse: () => ({ permissionDecision: 'deny' }),
        onErrorOccurred: () => ({ errorHandling: 'abort' }),
      },
      onPermissionRequest: () => ({ kind: 'reject', feedback: 'Warmup only' }),
      onElicitationRequest: async () => ({ action: 'cancel' }),
      onUserInputRequest: async () => { throw new Error('Warmup only'); },
    };
    session = existing
      ? await client.resumeSession(id, { ...isolated, suppressResumeEvent: true, continuePendingWork: false })
      : await client.createSession({ ...isolated, sessionId: id });
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, { once: true });
    // A length stop can trigger automatic continuation. Stop this copy as
    // soon as the first inference finishes, even if no output was visible.
    let answered = false;
    session.on('assistant.usage', () => {
      answered = true;
      abort();
    });
    try {
      await session.sendAndWait({ source: 'system', prompt: 'Cache warmup. No actions. Reply only with a period.' }, 30_000);
    } catch (error) {
      if (!answered) throw error;
    }
  } finally {
    signal.removeEventListener('abort', abort);
    await session?.disconnect().catch(() => {});
    await client.deleteSession(id);
  }
}
