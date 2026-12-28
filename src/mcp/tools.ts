import type { Client } from 'discord.js';
import { z } from 'zod';
import { FunctionService } from '../core/function_service.js';
import { getDiscordToolContracts } from '../core/tool_contract.js';
import type { Scheduler } from '../core/scheduler.js';
import { DiscordTools } from './discord_tools.js';
import { Questions } from './questions.js';

const ScheduleAddSchema = z.object({
  cron: z.string(),
  channelId: z.string(),
  prompt: z.string(),
  description: z.string().optional(),
  guildId: z.string().optional(),
});

const ScheduleIdSchema = z.object({
  id: z.string(),
});

export function createTools(discord: Client, scheduler: Scheduler, functions: FunctionService) {
  const messages = new DiscordTools(discord);
  const questions = new Questions(discord);
  return async (name: string, args: unknown, sessionKey: string) => {
    if (!getDiscordToolContracts().some(t => t.name === name)) throw new Error('Unknown tool');
    const text = (result: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(result) }] });
    switch (name) {
      case 'send_message': return messages.sendMessage(args, sessionKey);
      case 'get_messages': return messages.getMessages(args);
      case 'get_channels': return messages.getChannels(args);
      case 'ask_user': return questions.askUser(args);
      case 'add_schedule': return text({ success: true, schedule: scheduler.add(ScheduleAddSchema.parse(args)) });
      case 'list_schedules': return text({ schedules: scheduler.list() });
      case 'remove_schedule':
        return text(scheduler.remove(ScheduleIdSchema.parse(args).id) ? { success: true } : { error: 'Schedule not found' });
      default: return text(await functions.invoke(name, args));
    }
  };
}
