// Discord exposes the levels common to all three providers. Codex also
// accepts minimal in the bot policy.
export const reasoningEfforts = ['low', 'medium', 'high', 'xhigh'] as const;
export type ReasoningEffort = typeof reasoningEfforts[number];
const codexEfforts = ['minimal', ...reasoningEfforts] as const;
type PolicyEffort = typeof codexEfforts[number];

export function effortChoices(provider: string): readonly PolicyEffort[] {
  if (provider === 'codex') return codexEfforts;
  if (provider === 'claude' || provider === 'copilot') return reasoningEfforts;
  return [];
}

// An empty session override restores the bot default. Omit unsupported
// values so the provider can use its own default.
export function resolveEffort(provider: 'claude' | 'copilot', override?: string, env?: NodeJS.ProcessEnv): ReasoningEffort | undefined;
export function resolveEffort(provider: string, override?: string, env?: NodeJS.ProcessEnv): PolicyEffort | undefined;
export function resolveEffort(provider: string, override?: string, env = process.env) {
  const level = (override || env.AGENT_REASONING_EFFORT || '').trim().toLowerCase();
  return effortChoices(provider).find(choice => choice === level);
}
