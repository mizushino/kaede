import { z } from 'zod';

// JavaScript Date range, in milliseconds since the epoch.
export const timestamp = z.int().min(0).max(8_640_000_000_000_000);
const count = z.int().nonnegative();
export const metricsSchema = z.object({ requests: count, down: count, corrections: count, failures: count });
export type Evidence = z.infer<typeof metricsSchema>;

const id = z.string().min(1);
const rating = z.enum(['up', 'down']);
const experience = z.object({
  id, at: timestamp, question: z.string(),
  kind: z.literal('voice').optional(),
  voiceContext: z.array(z.object({
    role: z.enum(['user', 'assistant']), text: z.string(), replyId: id.optional(),
  })).optional(),
  replyId: id.optional(),
  additionalReplyIds: z.array(id).optional(),
  // One ID per logical send, excluding split fragments.
  answerIds: z.array(id).optional(),
  answerTimes: z.array(timestamp).optional(),
  chunkFeedback: z.array(z.object({ replyId: id, value: rating, at: timestamp.optional() })).optional(),
  answer: z.string().optional(),
  replyAt: timestamp.optional(),
  feedback: rating.optional(),
  downAt: timestamp.optional(),
  failure: z.enum(['tool', 'provider']).optional(),
  toolFailureAt: timestamp.optional(),
  providerFailureAt: timestamp.optional(),
  correction: z.string().optional(),
  correctionAt: timestamp.optional(),
  used: z.array(id).optional(),
  withheld: id.optional(),
  forecast: z.number().min(0).max(1).optional(),
  reviewed: z.boolean().optional(),
  instruction: z.literal(true).optional(),
  revision: z.string().optional(),
  signalAt: timestamp.optional(), // Older profiles recorded one time for all signals.
  functions: z.record(id, z.enum(['passed', 'failed'])).optional(),
  pendingDelivery: z.object({ source: metricsSchema.optional() }).optional(),
  counted: z.object({
    failure: z.literal(true).optional(), correction: z.literal(true).optional(), down: z.literal(true).optional(),
    suspendedDown: z.tuple([z.literal('source')]).optional(),
  }).optional(),
}).refine(e => !e.answerTimes || e.answerTimes.length === e.answerIds?.length);
export type Experience = z.infer<typeof experience>;

const report = z.object({
  at: timestamp,
  goal: z.string(),
  status: z.enum(['検証失敗', '採用', '手動復元', '低評価で復元', '変更なし']),
  score: z.object({ before: count, after: count, total: count, passed: z.boolean() }).optional(),
});

// Only procedures are mirrored. Check history separately before indexing or
// deciding whether recovery is needed, retaining unknown legacy fields on disk.
export const historySchema = z.object({
  session: id,
  events: z.array(experience),
  reports: z.array(report),
  compare: z.boolean().optional(),
});
export type History = z.infer<typeof historySchema>;
