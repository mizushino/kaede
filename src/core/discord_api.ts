import { z } from 'zod';
import { beginDelivery, type ActiveRequest } from './queue_state.js';
import { changeReaction, reactionFunctionGuide } from './reactions.js';

export const discordFunctionGuide = [
  reactionFunctionGuide,
  'For any Discord REST route set discord: "api" on the tool. Return {method, path, query?, body?, reason?, files?} from the handler.',
  'Use GET/POST/PUT/PATCH/DELETE and a path like /channels/123/messages (no host, /api/v10, query string or headers). Use a query object, JSON body and files [{name, data: base64}].',
  'The bot authenticates and returns {success, status, data}. Never test by changing live data.',
  'For editing your own message here, discord: "edit_message" accepts {channelId, messageId, content}. Both api and edit_message require a bot admin (app owner if unset).',
].join(' ');

const queryValue = z.union([z.string(), z.number(), z.boolean()]);
const apiSchema = z.strictObject({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string().min(2).max(4096),
  query: z.record(z.string(), z.union([queryValue, z.array(queryValue)])).optional(),
  body: z.unknown().optional(),
  reason: z.string().max(512).optional(),
  files: z.array(z.strictObject({
    name: z.string().min(1),
    data: z.base64(),
    key: z.string().min(1).optional(),
    contentType: z.string().optional(),
  })).min(1).optional(),
  appendToFormData: z.boolean().optional(),
});
const id = z.string().regex(/^[1-9]\d{0,19}$/);
const editSchema = z.strictObject({
  channelId: id,
  messageId: id,
  content: z.string().min(1).max(2000),
  result: z.unknown().optional(),
});

export type DiscordApiRequest = z.infer<typeof apiSchema>;
export type DiscordApiResponse = { success: true; status: number; data: unknown; truncated?: boolean };

// Only errors with a public, host-generated message may cross the MCP bridge.
export class DiscordApiError extends Error {}

// The worker is untrusted. Normalize each segment once, preserving @me and
// encoding emoji. Never allow URL parsing to change the route or API version.
function apiPath(path: string): string {
  try {
    if (!/^\/[a-zA-Z0-9_-]/.test(path)) throw new Error();
    const segments = path.slice(1).split('/').map(segment => {
      const value = decodeURIComponent(segment);
      if (!value || value === '.' || value === '..' || /[\p{Cc}\\/%?#]/u.test(value)) throw new Error();
      return encodeURIComponent(value).replaceAll('%40', '@');
    });
    return '/' + segments.join('/');
  } catch {
    throw new DiscordApiError('Invalid Discord API path. Use /resource/id and a separate query object.');
  }
}

export async function runDiscordOperation(request: ActiveRequest | undefined, action: unknown, input: unknown) {
  if (action === 'add_reaction' || action === 'remove_reaction') return changeReaction(request, action, input);
  if (action !== 'api' && action !== 'edit_message') throw new DiscordApiError('Unknown Discord operation. Use discord: "api" for REST.');
  if (!request?.discordApi || !request.requesterId) throw new DiscordApiError('No active Discord user request');
  request.signal?.throwIfAborted();

  let operation: DiscordApiRequest;
  let result: unknown;
  if (action === 'edit_message') {
    const edit = editSchema.safeParse(input);
    if (!edit.success || edit.data.channelId !== request.channelId) throw new DiscordApiError('Invalid message edit target or content');
    const { channelId, messageId, content } = edit.data;
    operation = { method: 'PATCH', path: `/channels/${channelId}/messages/${messageId}`, body: { content, allowed_mentions: { parse: [] } } };
    result = edit.data.result;
  } else {
    const parsed = apiSchema.safeParse(input);
    if (!parsed.success) throw new DiscordApiError('Invalid Discord API request. Expected {method, path, query?, body?, reason?, files?, appendToFormData?}.');
    operation = parsed.data;
    operation.path = apiPath(operation.path);
    if (operation.method === 'GET' && (operation.body !== undefined || operation.files)) {
      throw new DiscordApiError('Use query instead of body or files for Discord GET requests.');
    }
  }

  request.toolStarted = true;
  if (operation.method === 'GET') return request.discordApi(operation);
  const finish = beginDelivery(request);
  try {
    const response = await request.discordApi(operation);
    request.discordActionCompleted = true;
    if (operation.method === 'POST' && /^\/channels\/\d+\/messages$/.test(operation.path)) request.meter.sentMessages();
    return result ?? response;
  } finally {
    finish();
  }
}
