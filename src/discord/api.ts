import { type Client, DiscordAPIError, HTTPError, type RequestMethod, type ResponseLike } from 'discord.js';
import { DiscordApiError, type DiscordApiRequest, type DiscordApiResponse } from '../core/discord_api.js';
import { isAdmin } from '../security/admin.js';

// Only the Discord event supplies the identity. A workspace tool must never
// be able to grant itself the bot's permissions via its arguments.
async function authorized(client: Client, requesterId?: string) {
  if (!requesterId) return false;
  if (process.env.BOT_ADMIN_IDS?.trim()) return isAdmin(requesterId);
  const owner = client.application?.owner ?? (await client.application?.fetch())?.owner;
  return !!owner && ('ownerId' in owner ? owner.ownerId : owner.id) === requesterId;
}

function queryParams(query: DiscordApiRequest['query']) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    for (const item of Array.isArray(value) ? value : [value]) params.append(key, String(item));
  }
  return params;
}

// Discord can return credentials even on reads, e.g. when listing webhooks.
function redact(key: string, value: unknown) {
  if (/(?:^|_)(?:token|secret|authorization|secret_key)$/i.test(key)) return '[redacted]';
  if (typeof value !== 'string') return value;
  return value.replace(/(\/webhooks\/\d+\/)[^\s/?#]+/gi, '$1[redacted]');
}

async function apiResponse(response: ResponseLike): Promise<DiscordApiResponse> {
  const result: DiscordApiResponse = { success: true, status: response.status, data: null };
  // Preserve the acknowledgement even if the response body cannot be read.
  try {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length) return result;
    if (bytes.length > 256 * 1024) return { ...result, truncated: true };
    const type = response.headers.get('content-type')?.toLowerCase() ?? '';
    if (type.startsWith('application/json')) result.data = JSON.parse(bytes.toString(), redact);
    else if (type.startsWith('text/')) result.data = redact('', bytes.toString());
    else result.data = { base64: bytes.toString('base64'), contentType: type };
    return result;
  } catch {
    return { ...result, truncated: true };
  }
}

export async function requestDiscordApi(client: Client, operation: DiscordApiRequest,
  requesterId: string | undefined, signal: AbortSignal): Promise<DiscordApiResponse> {
  signal.throwIfAborted();
  try {
    if (!await authorized(client, requesterId)) {
      throw new DiscordApiError('Discord API requires a BOT_ADMIN_IDS requester, or the application owner when unset.');
    }
    signal.throwIfAborted();
    // Reuse the client's authenticated, rate-limited queue. Never forward
    // arbitrary options, headers, file paths, or a URL from the worker.
    const response = await client.rest.queueRequest({
      method: operation.method as RequestMethod,
      fullRoute: operation.path as `/${string}`,
      query: queryParams(operation.query),
      body: operation.body,
      reason: operation.reason,
      files: operation.files?.map(file => ({ ...file, data: Buffer.from(file.data, 'base64') })),
      appendToFormData: operation.appendToFormData,
      signal,
    });
    if (!response.ok) throw new DiscordApiError(`Discord API returned HTTP ${response.status}.`);
    return await apiResponse(response);
  } catch (error) {
    // discord.js clears the shared REST token on any authenticated 401,
    // including endpoints requiring another form of auth. Keep the logged-in
    // client usable for normal replies without retrying this operation.
    if (error instanceof DiscordAPIError && error.status === 401 && client.token) client.rest.setToken(client.token);
    signal.throwIfAborted();
    if (error instanceof DiscordApiError) throw error;
    // Library errors can include the request URL, body and headers.
    if (error instanceof DiscordAPIError || error instanceof HTTPError) {
      const code = error instanceof DiscordAPIError && typeof error.code === 'number' ? `, code ${error.code}` : '';
      throw new DiscordApiError(`Discord API failed (HTTP ${error.status}${code}). Check parameters and bot permissions.`);
    }
    throw new DiscordApiError('Discord API request failed. Check the outcome before repeating a write.');
  }
}
