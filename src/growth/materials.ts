import { botPaths } from '../core/config.js';
import fs from 'node:fs';
import { chatSettings, readText } from '../core/customization.js';
import { z } from 'zod';
import { storageRoot, workspacePath } from '../core/workspace_paths.js';
import { sensitive, unsafeLesson } from './review.js';

// The workspace may describe these operations, but cannot add executable ones.
export const operationKey = z.enum([
  'concise', 'bullets', 'compare', 'sources', 'rain', 'verify', 'recovery', 'sum', 'mean',
  'reaction', 'edit', 'lurk',
]);
const safe = (text: string) => !sensitive(text) && !unsafeLesson(text) &&
  !/[\p{C}<>@]|\d{9,}|\uFFFD/u.test(text);
const text = (length: number) => z.string().normalize('NFKC').trim().min(1).max(length).refine(safe);
const keyword = text(40).refine(t => t.length >= 2 || t === '傘');
const dictionary = z.partialRecord(operationKey, z.array(keyword).max(24));
export const description = text(100);
const descriptions = z.partialRecord(operationKey, description);
export const explorationTasks = ['simplify', 'documentation', 'coverage', 'combine'] as const;
const issue = z.enum(['context', 'recovery', 'capability', 'evidence', 'style', 'tool']);
const weight = z.number().int().min(1).max(5);
const weights = z.strictObject({ impact: weight, effort: weight, upkeep: weight });
const review = z.strictObject({
  days: z.number().int().min(1).max(21),
  minSamples: z.number().int().min(5).max(100),
  metric: z.enum(['balanced', 'reliability', 'accuracy', 'usefulness']),
});
const policy = z.object({
  strategy: z.enum(['balanced', 'reuse']),
  cooldownDays: z.number().int().min(7).max(56),
  review,
  questions: z.record(issue, weights),
});
const priorities = z.strictObject({
  ...policy.partial().shape,
  questions: z.partialRecord(issue, weights).optional(),
  review: review.partial().optional(),
  interests: z.array(z.strictObject({
    topic: text(80),
    priority: z.number().int().min(1).max(10),
  })).max(32).default([]),
  exploration: z.array(z.enum(explorationTasks)).min(1).max(explorationTasks.length)
    .refine(items => new Set(items).size === items.length).optional(),
  evaluation: z.enum(['smallest', 'speed']).optional(),
});
const workbook = z.strictObject({
  enabled: z.boolean().default(true),
  exercises: z.array(z.strictObject({ question: text(240), answer: text(120) })).max(12),
});
const limit = 16_384;
const exerciseFile = /^growth\/exercises\/[\p{L}\p{N}_-]{1,64}\.json$/u;

function template(file: string) {
  return fs.readFileSync(new URL('../../templates/default/' + file, import.meta.url), 'utf8');
}
export const operations = Object.freeze(z.record(operationKey, text(100))
  .parse(JSON.parse(template('growth/procedures.json'))));
const keywords = dictionary.parse(JSON.parse(template('growth/keywords.json')));
export const defaultReferences = template('knowledge/conversation.md');
export const defaultPolicy = policy.parse(JSON.parse(template('growth/interests.json')));
export const defaultVocabulary = { keywords, procedures: operations };

// Both live settings and Git proposals use these schemas. Replace parser
// diagnostics with a fixed message so errors never include workspace content.
function parse<T>(schema: z.ZodType<T>, content: string) {
  try {
    if (Buffer.byteLength(content) <= limit) {
      const decoded = JSON.parse(content);
      // Record parsers can silently discard this key. Reject it explicitly.
      if (decoded && !Object.hasOwn(decoded, '__proto__')) return schema.parse(decoded);
    }
  } catch { /* redact */ }
  throw new Error('Invalid growth material');
}

export function validateGrowthEdit(file: string, content: string) {
  if (file === 'config.json') parse(chatSettings, content);
  if (['AGENTS.md', 'personality.md', 'prompts/chat.md'].includes(file) && Buffer.byteLength(content) > limit) {
    throw new Error('Conversation instructions too large');
  }
  if (file === 'growth/keywords.json') parse(dictionary, content);
  if (file === 'growth/procedures.json') parse(descriptions, content);
  if (file === 'growth/interests.json') parse(priorities, content);
  if (file.startsWith('growth/exercises/') && file.endsWith('.json')) {
    if (!exerciseFile.test(file)) throw new Error('Invalid exercise filename');
    parse(workbook, content);
  }
}

function location(env: NodeJS.ProcessEnv, file: string) {
  return workspacePath(storageRoot(botPaths(env).workspace), file);
}

function read<T>(env: NodeJS.ProcessEnv, file: string, schema: z.ZodType<T>) {
  if (!fs.existsSync(location(env, file))) return;
  return parse(schema, readText(botPaths(env).workspace, file, limit));
}

function vocabulary(env: NodeJS.ProcessEnv) {
  return {
    keywords: { ...keywords, ...read(env, 'growth/keywords.json', dictionary) },
    procedures: { ...operations, ...read(env, 'growth/procedures.json', descriptions) },
  };
}

export function loadVocabulary(env: NodeJS.ProcessEnv) {
  try { return vocabulary(env); }
  catch { return defaultVocabulary; }
}

function preferences(env: NodeJS.ProcessEnv) {
  const settings = read(env, 'growth/interests.json', priorities);
  if (!settings) return;
  // Topics are already NFKC-normalized and trimmed by the schema.
  const unique = new Map<string, number>();
  for (const { topic, priority } of settings.interests) {
    unique.set(topic, Math.max(priority, unique.get(topic) ?? 0));
  }
  settings.interests = [...unique].map(([topic, priority]) => ({ topic, priority }))
    .sort((a,b) => b.priority - a.priority);
  return settings;
}

export function loadGrowthPreferences(env: NodeJS.ProcessEnv) {
  try { return preferences(env); }
  catch { return undefined; }
}

export function growthPolicy(env: NodeJS.ProcessEnv) {
  const settings = loadGrowthPreferences(env);
  return {
    strategy: settings?.strategy ?? defaultPolicy.strategy,
    cooldownDays: settings?.cooldownDays ?? defaultPolicy.cooldownDays,
    review: { ...defaultPolicy.review, ...settings?.review },
    questions: { ...defaultPolicy.questions, ...settings?.questions },
  };
}

export function loadInterests(env: NodeJS.ProcessEnv) {
  return loadGrowthPreferences(env)?.interests ?? [];
}

function extras(env: NodeJS.ProcessEnv) {
  const dir = location(env, 'growth/exercises');
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort();
  if (files.length > 12) throw new Error('Too many growth workbooks');
  return files.flatMap(name => {
    const file = 'growth/exercises/' + name;
    if (!exerciseFile.test(file)) throw new Error('Invalid exercise filename');
    const book = read(env, file, workbook);
    return book?.enabled ? book.exercises : [];
  });
}

export function loadExercises(env: NodeJS.ProcessEnv) {
  try { return extras(env); }
  catch { return []; }
}

export function validateGrowthMaterials(env: NodeJS.ProcessEnv) {
  vocabulary(env);
  preferences(env);
  extras(env);
}
