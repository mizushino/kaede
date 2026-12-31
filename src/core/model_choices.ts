// Offline suggestions shared by Codex and the GPT-compatible model menus.
// https://learn.chatgpt.com/docs/models
const gpt = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'];
const gemini = ['gemini-3.1-pro', 'gemini-3.5-flash'];

export function codexModelIds(raw?: string): string[] {
  const ids = raw?.split(',').map(id => id.trim()).filter(id => id && !/[\x00-\x1f\x7f-\x9f]/.test(id));
  return ids?.length ? [...new Set(ids)] : [...gpt];
}

// Offline examples for setup, before the provider is installed or logged in.
// A dedicated growth endpoint accepts Chat Completions independently of chat.
export function modelChoices(policy: NodeJS.ProcessEnv, customEndpoint = false): string[] {
  if (customEndpoint) return [...gpt, 'llama3'];
  switch (policy.AGENT_PROVIDER || 'copilot') {
    case 'codex': return codexModelIds(policy.CODEX_MODELS);
    case 'claude': return ['sonnet', 'opus', 'haiku'];
    case 'antigravity': return [...gemini];
    case 'acp': return [...gpt, 'claude-sonnet-4-6', ...gemini, 'llama3'];
    case 'copilot':
      if (!policy.COPILOT_PROVIDER_BASE_URL) {
        return [...gpt, 'claude-sonnet-4.6', 'claude-opus-4.8', 'claude-haiku-4.5', ...gemini];
      }
      switch (policy.COPILOT_PROVIDER_TYPE) {
        case 'anthropic': return ['claude-sonnet-4-6', 'claude-opus-4-8', 'claude-haiku-4-5'];
        case 'azure': return [...gpt];
        default: return [...gpt, 'llama3'];
      }
    default: return [];
  }
}
