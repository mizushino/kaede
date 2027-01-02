import fs from 'node:fs';
import { createInterface } from 'node:readline';

const send = value => console.log(JSON.stringify(value));
const threadId = 'saved';
let turns = 0;
function finish(id) {
  send({ method: 'turn/completed', params: { threadId, turn: { id, status: 'completed' } } });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({ id, result });
  const record = { method };
  if (method === 'thread/start') record.instructions = params.config.developer_instructions;
  if (method === 'turn/start' || method === 'turn/steer') {
    record.prompt = params.input[0].text;
    record.content = JSON.parse(record.prompt.split('\n')[0]).map(m => m.content);
    record.expected = params.expectedTurnId;
  }
  fs.appendFileSync('calls', JSON.stringify(record) + '\n');
  if (method === 'initialize') reply({});
  if (method === 'account/read') reply({ account: { type: 'chatgpt' } });
  if (method === 'thread/start') reply({ thread: { id: threadId } });
  if (method === 'turn/start') {
    const turnId = 'turn-' + ++turns;
    reply({ turn: { id: turnId } });
    if (turns > 1) finish(turnId);
  }
  if (method === 'turn/steer') {
    if (params.threadId !== threadId || params.expectedTurnId !== 'turn-1') process.exit(2);
    switch (process.env.FIXTURE_STEER) {
      case 'late':
        finish('turn-1');
        send({ id, error: { code: -32600, message: 'no active turn to steer' } });
        break;
      case 'conflict':
        send({ id, error: { code: -32600, message: 'expected active turn id `turn-1` but found `turn-2`' } });
        finish('turn-1');
        break;
      case 'nonSteerable':
        send({ id, error: { code: -32600, message: 'cannot steer a review turn',
          data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'review' } } } } });
        finish('turn-1');
        break;
      case 'internalError':
      case 'denied':
        send({ id, error: process.env.FIXTURE_STEER === 'denied' ?
          { code: -32600, message: 'access denied' } : { code: -32603, message: 'internal failure' } });
        finish('turn-1');
        break;
      case 'disconnect': process.exit(0);
      default:
        reply({ turnId: 'turn-1' });
        if (process.env.FIXTURE_STEER === 'multiple' && record.content[0] === 'やっぱり今日') break;
        if (process.env.FIXTURE_STEER === 'text') {
          send({ method: 'item/completed', params: { threadId, turnId: 'turn-1', item: {
            id: 'reply', type: 'mcpToolCall', server: 'discord', tool: 'send_message', status: 'completed', arguments: {},
          } } });
        }
        finish('turn-1');
    }
  }
}
