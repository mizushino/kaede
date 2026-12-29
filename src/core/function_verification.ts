import { isDeepStrictEqual } from 'node:util';
import { describeFunction, runIsolatedFunction } from '../security/function_runner.js';
import { runDiscordOperation } from './discord_api.js';
import type { ActiveRequest } from './queue_state.js';

export class FunctionVerificationError extends Error {}
type Expectation = { discord: unknown } | { result: unknown };

export function failedResult(value: unknown) {
  return !!value && typeof value === 'object' &&
    (('error' in value && !!value.error) || ('success' in value && value.success === false));
}

// Never use the active request, real client, delivery counters or learning
// telemetry for a test. A success string alone is not proof of a Discord call.
export async function verifyFunction(source: string, typescript: boolean, tool: string,
  args: Record<string, unknown>, expected: Expectation | Expectation[]) {
  let outgoing: unknown;
  const request: ActiveRequest = {
    channelId: String(args.channelId ?? '1'), requesterId: '1', model: 'verification',
    queue: [], meter: { sent: 0, sentMessages() {} },
    async react(action, target) {
      outgoing = {
        method: action === 'add_reaction' ? 'PUT' : 'DELETE',
        path: `/channels/${target.channelId}/messages/${target.messageId}/reactions/${encodeURIComponent(target.emoji)}/@me`,
      };
    },
    async discordApi(operation) {
      outgoing = operation;
      return { success: true, status: 204, data: null };
    },
  };
  try {
    const result = await runIsolatedFunction({ source, typescript, tool, args }, 3000,
      (action, input) => runDiscordOperation(request, action, input));
    const observed = outgoing === undefined ? { result } : { discord: outgoing };
    const alternatives = Array.isArray(expected) ? expected : [expected];
    if (failedResult(result) || !alternatives.some(item => isDeepStrictEqual(observed, item))) {
      throw new FunctionVerificationError('Function did not produce the expected result or Discord request.');
    }
    return { verified: true, simulated: true };
  } catch (error) {
    if (error instanceof FunctionVerificationError) throw error;
    throw new FunctionVerificationError('Function test failed. Check the tool, arguments and Discord operation.');
  }
}

// Independent fixtures for the two Discord procedures accepted by GROWTH.
// Exercise every operation on the same source revision, before publication.
export async function verifyDiscordSkill(name: 'reaction' | 'edit', source: string, typescript: boolean, skipUnrelated = false) {
  const tools = await describeFunction(source, typescript);
  // A general text editor can also be named edit.ts.
  if (skipUnrelated && !tools.some(item => ['edit_message', 'edit_own_message', 'add_reaction', 'remove_reaction'].includes(item.name))) return;
  const target = { channelId: '123456789012345678', messageId: '234567890123456789' };
  const path = `/channels/${target.channelId}/messages/${target.messageId}`;
  if (name === 'reaction') {
    for (const [tool, method] of [['add_reaction', 'PUT'], ['remove_reaction', 'DELETE']]) {
      if (!tools.some(item => item.name === tool)) throw new FunctionVerificationError('Missing reaction tool.');
      const emoji = '🎉';
      await verifyFunction(source, typescript, tool, { ...target, emoji },
        { discord: { method, path: path + '/reactions/' + encodeURIComponent(emoji) + '/@me' } });
    }
  } else {
    const tool = tools.find(item => item.name === 'edit_message' || item.name === 'edit_own_message');
    if (!tool) throw new FunctionVerificationError('Missing edit tool.');
    const content = '本文の編集テスト';
    const bodies = [{ content }, { content, allowed_mentions: { parse: [] } }];
    await verifyFunction(source, typescript, tool.name, { ...target, content },
      bodies.map(body => ({ discord: { method: 'PATCH', path, body } })));
  }
}
