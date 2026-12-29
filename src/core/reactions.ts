import { z } from 'zod';
import { beginDelivery, type ActiveRequest } from './queue_state.js';

export const reactionFunctionGuide =
  'For Discord reactions only, set discord: "add_reaction" or "remove_reaction" on the tool and return {channelId, messageId, emoji} from its handler. The bot authenticates for the current channel. No fetch or token needed.';

const id = z.string().regex(/^[1-9]\d{0,19}$/);
const reactionSchema = z.strictObject({
  channelId: id,
  messageId: id,
  emoji: z.string().min(1).max(64),
  result: z.unknown().optional(),
});

export type Reaction = Omit<z.infer<typeof reactionSchema>, 'result'>;
export type ReactionAction = 'add_reaction' | 'remove_reaction';
export type ReactionHandler = (action: ReactionAction, target: Reaction) => Promise<void>;

// Validate in the bot process even if the caller supplied a tool schema.
// A workspace worker can emit arbitrary JSON, including during discovery.
export async function changeReaction(request: ActiveRequest | undefined, action: unknown, args: unknown) {
  if (!request?.react) throw new Error('No active Discord turn');
  request.signal?.throwIfAborted();
  if (action !== 'add_reaction' && action !== 'remove_reaction') throw new Error('Unknown reaction operation');
  const parsed = reactionSchema.safeParse(args);
  if (!parsed.success || parsed.data.channelId !== request.channelId) throw new Error('Invalid reaction target');
  const { channelId, messageId, emoji, result } = parsed.data;
  const normalized = /^<a?:(\w+:\d+)>$/.exec(emoji)?.[1] ?? emoji;
  if (!/^\w{2,32}:[1-9]\d{0,19}$/.test(normalized) &&
      !/^(?:\p{RGI_Emoji}|\p{Extended_Pictographic}\uFE0F?)$/v.test(normalized)) {
    throw new Error('Invalid reaction emoji');
  }
  request.toolStarted = true;
  const finish = beginDelivery(request);
  try {
    await request.react(action, { channelId, messageId, emoji: normalized });
    request.reacted = true;
    return result ?? { success: true };
  } catch {
    throw new Error('Discord reaction failed. Check the message, emoji and permissions.');
  } finally {
    finish();
  }
}
