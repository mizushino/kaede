import { z } from 'zod';
import type { Client } from 'discord.js';
import { activeRequest } from '../core/queue_state.js';
import { askDiscordQuestion } from '../discord/questions.js';

const AskUserOptionSchema = z.object({
  label: z.string().min(1),
  description: z.string().optional(),
  preview: z.string().optional(),
});

const AskUserQuestionSchema = z.object({
  header: z.string().min(1).max(50).default('質問'),
  question: z.string().min(1),
  options: z.array(AskUserOptionSchema).min(2).max(10).optional(),
  multiSelect: z.boolean().default(false),
  allowFreeform: z.boolean().optional(),
});

const AskUserSchema = z.object({
  channelId: z.string(),
  questions: z.array(AskUserQuestionSchema).min(1).max(4),
});

export async function askUser(discord: Client, args: unknown, sessionKey: string) {
  const parsed = AskUserSchema.parse(args);
  const target = activeRequest(sessionKey);
  if (!target?.requesterId || target.channelId !== parsed.channelId) throw new Error('No matching Discord requester');

  const responses = [];
  for (const question of parsed.questions) {
    const result = await askDiscordQuestion(discord, target, question);
    if (result.cancelled || activeRequest(sessionKey) !== target) throw new Error('Discord request ended');
    responses.push({ header: question.header, question: question.question, ...result });
    if (result.timedOut) break;
  }
  return { content: [{ type: 'text' as const, text: JSON.stringify({ responses }) }] };
}
