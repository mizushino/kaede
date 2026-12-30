import { defineTool } from '@github/copilot-sdk';
import type { ToolResultObject } from '@github/copilot-sdk';
import { z } from 'zod';
import type { Messenger } from './messenger.js';
import type { Scheduler } from './scheduler.js';
import { deferReplyIfPending, stopSpeaking, type ActiveRequest } from './queue_state.js';
import { getMessagesDescription, interruptDescription, sendMessageDescription, stopSpeakingDescription } from './tool_contract.js';
import { areScheduleManagementToolsEnabled } from './tool_features.js';

export interface ToolContext {
  model: string;
  request(): ActiveRequest | undefined;
  messenger: Messenger;
  scheduler?: Scheduler;
}

function toolSuccess(value: unknown): ToolResultObject {
  return {
    textResultForLlm: typeof value === 'string' ? value : JSON.stringify(value),
    resultType: 'success',
  };
}

function toolFailure(message: string): ToolResultObject {
  return {
    textResultForLlm: message,
    resultType: 'failure',
    error: message,
  };
}

export function createTools(ctx: ToolContext) {
  const tools = [
    defineTool('send_message', {
      description: sendMessageDescription,
      parameters: z.object({
        channelId: z.string().describe('Channel ID'),
        content: z.string().describe('Message content to send').optional(),
        messageId: z.string().describe('Optional: Message ID to reply to').optional(),
        imagePath: z.string().describe('Optional: Path to image file to attach').optional(),
        interrupt: z.boolean().describe(interruptDescription).optional(),
      }),
      skipPermission: true,
      handler: async ({ channelId, content, messageId, imagePath, interrupt }) => {
        const request = ctx.request();
        if (!request) return toolFailure('No active Discord turn');
        try {
          const deferred = deferReplyIfPending(request, { channelId, content, messageId, imagePath, interrupt });
          if (deferred) {
            ctx.messenger.stopTyping();
            return toolSuccess(deferred);
          }
          const sent = await ctx.messenger.sendMessage(channelId, content, messageId, imagePath, interrupt);
          ctx.messenger.stopTyping();
          return toolSuccess(sent);
        } catch (err: unknown) {
          request.sendFailed = true;
          return toolFailure((err as Error).message);
        }
      },
    }),

    defineTool('stop_speaking', {
      description: stopSpeakingDescription,
      parameters: z.object({}),
      skipPermission: true,
      handler: async () => {
        try {
          return toolSuccess(stopSpeaking(ctx.request()));
        } catch (err: unknown) {
          return toolFailure((err as Error).message);
        }
      },
    }),

    defineTool('get_messages', {
      description: getMessagesDescription,
      parameters: z.object({
        channelId: z.string().describe('Channel ID'),
        limit: z.number().min(1).max(100).default(10).describe('Number of messages to fetch'),
      }),
      skipPermission: true,
      handler: async ({ channelId, limit }) => {
        try {
          return toolSuccess(await ctx.messenger.getMessages(channelId, limit));
        } catch (err: unknown) {
          return toolFailure((err as Error).message);
        }
      },
    }),

    defineTool('get_channels', {
      description: 'Get list of channels in a server',
      parameters: z.object({
        serverId: z.string().describe('Server ID'),
      }),
      skipPermission: true,
      handler: async ({ serverId }) => {
        try {
          return toolSuccess(await ctx.messenger.getChannels(serverId));
        } catch (err: unknown) {
          return toolFailure((err as Error).message);
        }
      },
    }),

  ];

  const scheduler = ctx.scheduler;
  if (scheduler && areScheduleManagementToolsEnabled()) {
    return [
      ...tools,
      defineTool('add_schedule', {
        description: 'Register a scheduled task that sends a message to a channel on a cron schedule (timezone: Asia/Tokyo)',
        parameters: z.object({
          cron: z.string().describe('Cron expression (e.g. "0 9 * * *" for every day at 9:00 AM)'),
          channelId: z.string().describe('Target channel ID to send the prompt to'),
          prompt: z.string().describe('The message/prompt to send when the schedule fires'),
          description: z.string().describe('Human-readable description of the schedule').optional(),
          guildId: z.string().describe('Optional: Server/guild ID for server-scoped sessions').optional(),
        }),
        skipPermission: true,
        handler: async ({ cron, channelId, prompt, description, guildId }) => {
          try {
            const entry = scheduler.add({ cron, channelId, prompt, description, guildId });
            return toolSuccess({ success: true, schedule: entry });
          } catch (err: unknown) {
            return toolFailure((err as Error).message);
          }
        },
      }),
      defineTool('list_schedules', {
        description: 'List all registered scheduled tasks',
        parameters: z.object({}),
        skipPermission: true,
        handler: async () => {
          return toolSuccess({ schedules: scheduler.list() });
        },
      }),
      defineTool('remove_schedule', {
        description: 'Remove a scheduled task by ID',
        parameters: z.object({
          id: z.string().describe('Schedule ID to remove'),
        }),
        skipPermission: true,
        handler: async ({ id }) => {
          const removed = scheduler.remove(id);
          return removed ? toolSuccess({ success: true }) : toolFailure(`Schedule "${id}" not found`);
        },
      }),
    ];
  }

  return tools;
}
