import { filterEnabledTools } from './tool_features.js';
import { discordFunctionGuide } from './discord_api.js';

type JsonSchema = {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
};

export type ToolContract = {
  name: string;
  description: string;
  inputSchema: JsonSchema;
};

export const sendMessageDescription =
  'For voice, use channelId and content. New replies interrupt by default. voiceQueued means the call accepted the reply with no chat post. For text, send text, an image or both. The input messageId is the reply target. Returns your username, userId and new messageId. Long replies split automatically. For edits use the returned messageId or the relevant ID in messageIds (all parts in order). Never repost after an edit fails.';
export const interruptDescription =
  'Voice only. Set false to play after all earlier speech. Omit or set true to replace current speech and queued continuations.';
export const stopSpeakingDescription =
  'Voice only. Stop current and queued speech in this call without replying. Keep listening. Use when asked to stop talking or wait.';
export const getMessagesDescription =
  'Get recent Discord messages with messageId, username and userId. To edit a past reply, match its content and verify isSelf is true.';

const BASE_DISCORD_TOOL_CONTRACTS: ToolContract[] = [
  {
    name: 'ask_user',
    description: 'Ask one or more questions in Discord and wait for the user response. Use this when you need clarification or want the user to choose from options.',
    inputSchema: {
      type: 'object',
      properties: {
        channelId: { type: 'string', description: 'Discord channel ID' },
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          items: {
            type: 'object',
            properties: {
              header: { type: 'string', description: 'Short label for the question' },
              question: { type: 'string', description: 'Question text to ask the user' },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    description: { type: 'string' },
                    preview: { type: 'string' },
                  },
                  required: ['label'],
                },
              },
              multiSelect: { type: 'boolean', description: 'Allow selecting multiple options' },
              allowFreeform: { type: 'boolean', description: 'Allow freeform text in addition to the options' },
            },
            required: ['header', 'question'],
          },
        },
      },
      required: ['channelId', 'questions'],
    },
  },
  {
    name: 'send_message',
    description: sendMessageDescription,
    inputSchema: {
      type: 'object',
      properties: {
        channelId: { type: 'string', description: 'Discord channel ID' },
        content: { type: 'string', description: 'Message content' },
        messageId: { type: 'string', description: 'Message ID to reply to' },
        imagePath: { type: 'string', description: 'Path to an image file to upload' },
        interrupt: { type: 'boolean', description: interruptDescription },
      },
      required: ['channelId'],
    },
  },
  {
    name: 'stop_speaking',
    description: stopSpeakingDescription,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_messages',
    description: getMessagesDescription,
    inputSchema: {
      type: 'object',
      properties: {
        channelId: { type: 'string', description: 'Discord channel ID' },
        limit: { type: 'number', minimum: 1, maximum: 100, default: 10 },
      },
      required: ['channelId'],
    },
  },
  {
    name: 'get_channels',
    description: 'Get channels in a Discord server.',
    inputSchema: {
      type: 'object',
      properties: {
        serverId: { type: 'string', description: 'Discord server ID' },
      },
      required: ['serverId'],
    },
  },
  {
    name: 'list_funcs',
    description: 'List installed functions.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_func',
    description: 'Read a function file\'s source code.',
    inputSchema: {
      type: 'object',
      properties: {
        filename: { type: 'string', description: 'Function filename' },
      },
      required: ['filename'],
    },
  },
  {
    name: 'write_func',
    description: 'Write a standalone ESM .ts/.js/.mjs file exporting name, description and createTools() returning tools with name, description, parameters (Zod or JSON schema) and handler. No credentials, bot context or file access. Test with verify_func before claiming success. ' + discordFunctionGuide,
    inputSchema: {
      type: 'object',
      properties: {
        filename: { type: 'string', description: 'Function filename' },
        content: { type: 'string', description: 'Full module source' },
      },
      required: ['filename', 'content'],
    },
  },
  {
    name: 'delete_func',
    description: 'Delete a function file.',
    inputSchema: {
      type: 'object',
      properties: {
        filename: { type: 'string', description: 'Function filename' },
      },
      required: ['filename'],
    },
  },
  {
    name: 'verify_func',
    description: 'Test a workspace tool on synthetic inputs without calling the Discord client. Supply expected as {discord: {method, path, body?, query?, ...}} for the exact outgoing request or {result: value} for a plain return value. Use run_func only for an actual requested action.',
    inputSchema: {
      type: 'object',
      properties: {
        filename: { type: 'string' },
        tool: { type: 'string' },
        args: { type: 'object' },
        expected: { type: 'object', properties: { discord: { type: 'object' }, result: {} } },
      },
      required: ['filename', 'tool', 'args', 'expected'],
    },
  },
  {
    name: 'run_func',
    description: 'Run a tool from a function file.',
    inputSchema: {
      type: 'object',
      properties: {
        filename: { type: 'string', description: 'Function filename' },
        tool: { type: 'string', description: 'Tool name to invoke' },
        args: { type: 'object', description: 'Tool arguments' },
      },
      required: ['filename', 'tool'],
    },
  },
  {
    name: 'add_schedule',
    description: 'Register a scheduled task that sends a message to a channel on a cron schedule (timezone: Asia/Tokyo).',
    inputSchema: {
      type: 'object',
      properties: {
        cron: { type: 'string', description: 'Cron expression' },
        channelId: { type: 'string', description: 'Target channel ID to send the prompt to' },
        prompt: { type: 'string', description: 'The message/prompt to send when the schedule fires' },
        description: { type: 'string', description: 'Human-readable description of the schedule' },
        guildId: { type: 'string', description: 'Optional server/guild ID for server-scoped sessions' },
      },
      required: ['cron', 'channelId', 'prompt'],
    },
  },
  {
    name: 'list_schedules',
    description: 'List all registered scheduled tasks.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'remove_schedule',
    description: 'Remove a scheduled task by ID.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Schedule ID to remove' },
      },
      required: ['id'],
    },
  },
];

export function getDiscordToolContracts(): ToolContract[] {
  return filterEnabledTools(BASE_DISCORD_TOOL_CONTRACTS);
}

export function getClaudeDiscordAllowedTools(): string[] {
  return getDiscordToolContracts().map(tool => `mcp__discord__${tool.name}`);
}
