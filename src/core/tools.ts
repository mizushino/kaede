import { defineTool, type ToolResultObject } from '@github/copilot-sdk';
import type { Messenger } from './messenger.js';
import type { Scheduler } from './scheduler.js';
import { stopSpeaking, type ActiveRequest } from './queue_state.js';
import { manageSchedule, runSlashCommand, sendReply } from './tool_actions.js';
import { toolDescriptions, toolInputs } from './tool_contract.js';
import { areScheduleManagementToolsEnabled, SCHEDULE_MANAGEMENT_TOOL_NAMES } from './tool_features.js';

export interface ToolContext {
  model: string;
  request(): ActiveRequest | undefined;
  messenger: Messenger;
  scheduler?: Scheduler;
}

function nativeTool(name: keyof typeof toolInputs, invoke: (args: unknown) => unknown) {
  return defineTool<unknown>(name, {
    description: toolDescriptions[name],
    parameters: toolInputs[name],
    skipPermission: true,
    handler: async (args): Promise<ToolResultObject> => {
      try {
        const value = await invoke(args);
        return { textResultForLlm: JSON.stringify(value), resultType: 'success' };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Discord tool failed';
        return { textResultForLlm: message, resultType: 'failure', error: message };
      }
    },
  });
}

export function createTools(ctx: ToolContext) {
  const tools = [
    nativeTool('send_message', async args => {
      const sent = await sendReply(args, ctx.request(), ({ channelId, content, messageId, imagePath, interrupt }) =>
        ctx.messenger.sendMessage(channelId, content, messageId, imagePath, interrupt));
      ctx.messenger.stopTyping();
      return sent;
    }),
    nativeTool('stop_speaking', () => stopSpeaking(ctx.request())),
    nativeTool('slash_command', args => runSlashCommand(args, ctx.request())),
    nativeTool('get_messages', args => {
      const { channelId, limit } = toolInputs.get_messages.parse(args);
      return ctx.messenger.getMessages(channelId, limit);
    }),
    nativeTool('get_channels', args => ctx.messenger.getChannels(toolInputs.get_channels.parse(args).serverId)),
  ];
  if (ctx.scheduler && areScheduleManagementToolsEnabled()) {
    for (const name of SCHEDULE_MANAGEMENT_TOOL_NAMES) {
      tools.push(nativeTool(name, args => manageSchedule(name, args, ctx.scheduler,
        (channel, guild) => ctx.messenger.validateScheduleTarget(channel, guild), ctx.request()?.signal)));
    }
  }
  return tools;
}
