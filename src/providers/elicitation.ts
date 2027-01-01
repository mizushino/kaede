import type { Messenger } from '../core/messenger.js';

export type ElicitationSchemaProperty = {
  title?: string;
  description?: string;
  type?: string;
  enum?: string[];
  oneOf?: Array<{ const?: string; title?: string }>;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  default?: unknown;
};

export type ElicitationSchema = {
  properties?: Record<string, ElicitationSchemaProperty>;
  required?: string[];
};

export type ElicitationOutcome =
  | { action: 'accept'; content: Record<string, string | number | boolean> }
  | { action: 'cancel' }
  | { action: 'decline' };

function fieldValue(field: ElicitationSchemaProperty, value: unknown) {
  if (field.type === 'boolean') return typeof value === 'boolean' ? value : undefined;
  if (field.type === 'integer' || field.type === 'number') {
    if (typeof value === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
      value = Number(value);
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    if (field.type === 'integer' && !Number.isSafeInteger(value)) return;
    if (field.minimum !== undefined && value < field.minimum) return;
    if (field.maximum !== undefined && value > field.maximum) return;
    return value;
  }
  if ((field.type && field.type !== 'string') || typeof value !== 'string') return;
  if (field.enum && !field.enum.includes(value)) return;
  if (field.oneOf && !field.oneOf.some(option => option.const === value)) return;
  if (field.minLength !== undefined && [...value].length < field.minLength) return;
  if (field.maxLength !== undefined && [...value].length > field.maxLength) return;
  return value;
}

// Both Claude and Copilot expect either a complete, valid form or a cancellation.
export async function elicit(messenger: Messenger, message: string, schema: ElicitationSchema,
  timeoutMs: number): Promise<ElicitationOutcome> {
  const signal = messenger.activeRequest?.signal;
  const fields = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  if (signal?.aborted || [...required].some(key => !Object.hasOwn(fields, key))) return { action: 'cancel' };
  if (!Object.keys(fields).length) {
    const approved = await messenger.requestConfirmation(message, timeoutMs);
    if (approved === undefined || signal?.aborted) return { action: 'cancel' };
    return approved ? { action: 'accept', content: {} } : { action: 'decline' };
  }

  const content: Record<string, string | number | boolean> = {};
  for (const [key, field] of Object.entries(fields)) {
    const title = field.title ?? key;
    const description = field.description ? '\n' + field.description : '';
    const suffix = required.has(key) ? ' (必須)' : ' (任意)';
    const prompt = message + '\n\n**' + title + '**' + suffix + description;
    let input: unknown;
    if (field.type === 'boolean') {
      input = await messenger.requestConfirmation(prompt, timeoutMs);
      // A timeout or deleted prompt must never supply an affirmative default.
      if (input === undefined) return { action: 'cancel' };
    } else {
      const choices = field.oneOf?.map(option => option.title ?? option.const ?? '') ?? field.enum;
      if (choices && (!choices.length || choices.some(c => !c) || new Set(choices).size !== choices.length)) {
        return { action: 'cancel' };
      }
      const { answer } = await messenger.requestUserInput(prompt, choices, !choices);
      if (answer.trim()) {
        const index = choices?.indexOf(answer);
        if (index === -1) return { action: 'cancel' };
        input = index !== undefined && field.oneOf ? field.oneOf[index].const : answer;
      }
    }
    if (signal?.aborted) return { action: 'cancel' };
    if (input === undefined) {
      if (required.has(key)) return { action: 'cancel' };
      if (field.default === undefined) continue;
      input = field.default;
    }
    const value = fieldValue(field, input);
    if (value === undefined) return { action: 'cancel' };
    content[key] = value;
  }
  return { action: 'accept', content };
}
