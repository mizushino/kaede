import { toolInputs } from '../core/tool_contract.js';
import type { Client } from 'discord.js';
import { activeRequest } from '../core/queue_state.js';
import { askDiscordQuestion } from '../discord/questions.js';

export async function askUser(discord: Client, args: unknown, sessionKey: string) {
  const parsed = toolInputs.ask_user.parse(args);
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
