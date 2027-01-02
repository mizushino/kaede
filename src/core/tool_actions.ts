import type { Messenger, SendMessageResult } from './messenger.js';
import { beginDelivery, deferReplyIfPending, type ActiveRequest, type Reply } from './queue_state.js';
import type { Scheduler } from './scheduler.js';
import { toolInputs } from './tool_contract.js';
import type { SCHEDULE_MANAGEMENT_TOOL_NAMES } from './tool_features.js';

export async function runSlashCommand(args: unknown, request?: ActiveRequest) {
  if (!request?.slashCommand || !request.requesterId || !request.signal ||
      request.kind === 'schedule' || request.kind === 'command') throw new Error('No active Discord conversation');
  request.signal.throwIfAborted();
  request.voice?.signal.throwIfAborted();
  const input = toolInputs.slash_command.parse(args);
  const options = input.command === '/model set' ? ['model_id', 'effort']
    : input.command === '/voice set' ? ['voice'] : input.command === '/voice volume' ? ['percent'] : [];
  if (Object.keys(input).some(key => key !== 'command' && !options.includes(key))) {
    throw new Error('Unexpected command option');
  }
  request.toolStarted = true;
  const finish = beginDelivery(request);
  try {
    const command = request.slashCommand;
    const result = await command(input, request.signal);
    if (result.delivered) request.discordActionCompleted = true;
    // Join failures are fixed, user-facing messages. Never forward arbitrary
    // tool output or the provider's private final text to Discord.
    if (command === request.slashCommand) {
      request.commandFallback = input.command === '/voice join' && !result.delivered ? result.message : undefined;
    }
    return result;
  } finally {
    finish();
  }
}

// Only the standalone MCP server may send without a Discord turn.
export async function sendReply(args: unknown, target: ActiveRequest | 'standalone' | undefined,
  deliver: (reply: Reply) => Promise<SendMessageResult>) {
  if (!target) throw new Error('No active Discord turn');
  const request = target === 'standalone' ? undefined : target;
  try {
    const reply = toolInputs.send_message.parse(args);
    const deferred = request && deferReplyIfPending(request, reply);
    return deferred ?? await deliver(reply);
  } catch (error) {
    if (request) request.sendFailed = true;
    throw error;
  }
}

export class ScheduleNotFound extends Error {
  constructor() { super('Schedule not found'); }
}

export async function manageSchedule(name: typeof SCHEDULE_MANAGEMENT_TOOL_NAMES[number], args: unknown,
  scheduler: Scheduler | undefined, validate: Messenger['validateScheduleTarget'], signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!scheduler) throw new Error('Schedule management unavailable');
  switch (name) {
    case 'add_schedule': {
      const entry = toolInputs.add_schedule.parse(args);
      await validate(entry.channelId, entry.guildId);
      signal?.throwIfAborted();
      return { success: true, schedule: scheduler.add(entry) };
    }
    case 'list_schedules':
      return { schedules: scheduler.list() };
    case 'remove_schedule':
      if (!scheduler.remove(toolInputs.remove_schedule.parse(args).id)) throw new ScheduleNotFound();
      return { success: true };
  }
}
