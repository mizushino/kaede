import type { Client } from 'discord.js';
import { z } from 'zod';
import { DiscordApiError } from '../core/discord_api.js';
import { FunctionVerificationError } from '../core/function_verification.js';
import type { FunctionService } from '../core/function_service.js';
import { getDiscordToolContracts } from '../core/tool_contract.js';
import { activeRequest, stopSpeaking } from '../core/queue_state.js';
import type { Scheduler } from '../core/scheduler.js';
import { DiscordTools } from './discord_tools.js';
import { askUser } from './questions.js';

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

export function createTools(discord: Client, scheduler: Scheduler | undefined, functions: FunctionService) {
  const messages = new DiscordTools(discord);
  const schedules = () => {
    if (!scheduler) throw new Error('Schedule management unavailable');
    return scheduler;
  };
  return async (name: string, args: unknown, sessionKey: string) => {
    if (!getDiscordToolContracts().some(t => t.name === name)) throw new Error('Unknown tool');
    const request = activeRequest(sessionKey);
    request?.signal?.throwIfAborted();
    if (request) request.toolStarted = true;
    const text = (result: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(result) }] });
    switch (name) {
      case 'send_message': return messages.sendMessage(args, sessionKey);
      case 'stop_speaking': return text(stopSpeaking(request));
      case 'get_messages': return messages.getMessages(args);
      case 'get_channels': return messages.getChannels(args);
      case 'ask_user': return askUser(discord, args, sessionKey);
      case 'add_schedule': return text({ success: true, schedule: schedules().add(ScheduleAddSchema.parse(args)) });
      case 'list_schedules': return text({ schedules: schedules().list() });
      case 'remove_schedule':
        return text(schedules().remove(ScheduleIdSchema.parse(args).id) ? { success: true } : { error: 'Schedule not found' });
      default:
        try {
          return text(await functions.invoke(name, args, request));
        } catch (error) {
          if (error instanceof DiscordApiError || error instanceof FunctionVerificationError) {
            return { ...text({ error: error.message }), isError: true };
          }
          throw error;
        }
    }
  };
}
