import { modelChoices } from '../../core/model_choices.js';
import { yesNo, type Ask, type Choice, type ConsoleIO } from '../dialog.js';
import type { Values } from '../files.js';

export const nonempty = (value: string) => !!value && !/[\x00-\x1f\x7f-\x9f]/.test(value);
export const ids = (value: string) => !value || /^\d{1,20}(,\s*\d{1,20})*$/.test(value);
export const validUrl = (value: string) => {
  try {
    const url = new URL(value);
    return !url.username && !url.password && ['http:', 'https:'].includes(url.protocol);
  } catch { return false; }
};

export function questions(ask: Ask, print: ConsoleIO['print'], policy: Values, secrets: Values) {
  const clearCredentials = (...keys: string[]) => {
    if (keys.some(key => secrets[key])) print('接続先を変更したため、以前の認証情報は引き継ぎません。');
    for (const key of keys) delete secrets[key];
  };
  const field = async (key: string, label: string, fallback = '', check?: (value: string) => boolean) =>
    policy[key] = await ask(label, { initial: policy[key] ?? fallback, check, clearable: check?.('') ?? true });
  const secret = async (key: string, label: string, optional = false, validate?: (value: string) => boolean) => {
    const check = (v: string) => (!v && optional) || (nonempty(v) && validate?.(v) !== false);
    const initial = secrets[key] && check(secrets[key]) ? secrets[key] : undefined;
    const value = await ask(label, { initial, hidden: true, clearable: optional, check });
    if (value) secrets[key] = value;
    else delete secrets[key];
  };
  const toggle = async (key: string, label: string, initial = policy[key] === '1') => {
    const value = await yesNo(ask, label, initial);
    policy[key] = value ? '1' : '0';
    return value;
  };
  const model = async (label: string, key: 'AGENT_MODEL' | 'GROWTH_MODEL', required = false) => {
    const growth = key === 'GROWTH_MODEL';
    const choices: Choice[] = modelChoices(policy, growth && !!policy.GROWTH_CHAT_URL);
    if (policy[key] && !choices.includes(policy[key])) choices.push([policy[key], '現在のモデル（' + policy[key] + '）']);
    if (!required) choices.unshift(['', growth ? '通常会話と同じ' : 'プロバイダーの既定モデル']);
    policy[key] = await ask(label, {
      choices, initial: policy[key], custom: true, clearable: !required,
      check: v => (!required && !v) || nonempty(v),
    });
  };
  return { ask, print, policy, secrets, field, secret, clearCredentials, toggle, model };
}
export type Questions = ReturnType<typeof questions>;
