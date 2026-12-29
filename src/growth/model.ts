import { startMeter, type Meter } from './meter.js';
import { bounded, control, PermanentFailure, retry, operationSignal } from './control.js';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { inferText } from '../providers/inference.js';

const count = z.number().int().nonnegative();
export const metricsSchema = z.object({ requests: count, down: count, corrections: count, failures: count });
export type Evidence = z.infer<typeof metricsSchema>;

// Retrying the same payload cannot help. Reflection can split the observations.
export class InputTooLarge extends PermanentFailure {}
export class InferenceFailed extends Error {}
export class InvalidModelResponse extends Error {
  constructor(readonly reason: 'json' | 'proposal' | 'source' | 'goal' | 'lesson' | 'triggers' | 'steps') {
    super(reason === 'source' ? 'Unknown experience' : 'Growth inference failed');
  }
}

export function usesAiReflection(env: NodeJS.ProcessEnv) {
  return (env.GROWTH_REFLECT_WITH_AI?.trim() || '1') === '1';
}

function providerName(env: NodeJS.ProcessEnv) {
  return env.AGENT_PROVIDER?.trim().toLowerCase() || 'copilot';
}

// Keep practice results scoped to the provider without persisting command arguments or credentials.
export function growthAiOrigin(env: NodeJS.ProcessEnv): string | undefined {
  if (!usesAiReflection(env)) return;
  if (env.GROWTH_CHAT_URL?.trim()) return new URL(env.GROWTH_CHAT_URL).origin;
  const provider = providerName(env);
  const settings: Record<string, (string | undefined)[]> = {
    copilot: [env.COPILOT_PROVIDER_BASE_URL, env.COPILOT_PROVIDER_TYPE],
    claude: [env.CLAUDE_COMMAND, env.ANTHROPIC_BASE_URL],
    codex: [env.CODEX_PATH, env.CODEX_BASE_URL, env.CODEX_CONFIG_JSON],
    antigravity: [env.ANTIGRAVITY_COMMAND, env.ANTIGRAVITY_ARGS],
    acp: [env.ACP_COMMAND, env.ACP_ARGS, env.ACP_ENV_BASE_URL],
  };
  return provider + ':' + createHash('sha256').update(JSON.stringify(settings[provider] ?? [])).digest('hex');
}

export async function askModel(env: NodeJS.ProcessEnv, instructions: string, data: unknown): Promise<unknown> {
  return askValidatedModel(env, instructions, data, value => value);
}

// Validate within the same retry budget as transport and JSON parsing. Never
// send the rejected draft, validation errors or provider diagnostics back.
export async function askValidatedModel<T>(
  env: NodeJS.ProcessEnv, instructions: string, data: unknown, validate: (value: unknown) => T,
  canRetry?: () => boolean,
): Promise<T | null> {
  const prompt = JSON.stringify(data);
  let correction = '';
  return retry(async attempt => {
    if (attempt && canRetry && !canRetry()) return null;
    const system = instructions + correction;
    const meter = startMeter(env, Buffer.byteLength(system) + Buffer.byteLength(prompt));
    try {
      const value = await bounded(() => infer(env, system, prompt, meter));
      return validate(value);
    }
    catch (error) {
      control()?.remaining();
      if (error instanceof PermanentFailure) throw error;
      if (error instanceof InvalidModelResponse) {
        correction = '\nThe previous response was invalid (' + error.reason + '). Follow the required JSON format exactly.';
        throw error;
      }
      throw new InferenceFailed('Growth inference failed');
    } finally { meter.settle(); }
  });
}

async function infer(env: NodeJS.ProcessEnv, instructions: string, prompt: string, meter: Meter) {
  const url = env.GROWTH_CHAT_URL?.trim();
  const model = env.GROWTH_MODEL?.trim() || env.AGENT_MODEL?.trim() || undefined;
  if (url) {
    if (!model) throw new Error('Set GROWTH_MODEL or AGENT_MODEL for GROWTH_CHAT_URL');
    // A custom endpoint only receives its own credentials. Never replay the
    // bot's provider token there or retry a failed call with a different provider.
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: operationSignal(90_000),
      headers: { 'Content-Type': 'application/json', ...(env.GROWTH_API_KEY ? { Authorization: 'Bearer ' + env.GROWTH_API_KEY } : {}) },
      body: JSON.stringify({ model, messages: [
        { role: 'system', content: instructions }, { role: 'user', content: prompt },
      ] }),
    });
    if (response.status === 413) throw new InputTooLarge('Growth input too large');
    if (!response.ok && response.status < 500 && ![408, 429].includes(response.status)) {
      throw new PermanentFailure('Growth inference failed');
    }
    if (!response.ok) throw new Error('Growth inference failed');
    const body = await response.json() as { usage?: { prompt_tokens: number; completion_tokens: number }; choices: Array<{ message: { content: string } }> };
    meter.usage(body.usage?.prompt_tokens, body.usage?.completion_tokens);
    meter.response(body.choices[0].message.content);
    return parseResponse(body.choices[0].message.content);
  }

  const text = await inferText(env, {
    model, system: 'Respond with JSON only. Do not use tools.\n' + instructions,
    input: prompt, signal: operationSignal(90_000), usage: meter.usage,
  });
  meter.response(text);
  return parseResponse(text);
}

function parseResponse(text: string) {
  const content = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(content);
  try { return JSON.parse(fenced?.[1] ?? content); }
  catch { throw new InvalidModelResponse('json'); }
}
