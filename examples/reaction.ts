import { z } from 'zod';

export const name = 'reaction';
export const description = 'Discord のメッセージにリアクションを追加し、自分のリアクションを取り消します。';

export function createTools() {
  const parameters = z.object({
    channelId: z.string().describe('依頼を受けたチャンネルまたはスレッドの ID'),
    messageId: z.string().describe('対象のメッセージ ID'),
    emoji: z.string().describe('絵文字を1つ。例は 👍、❤️、🎉'),
  });

  return [
    {
      name: 'add_reaction',
      description: '指定したメッセージにリアクションを追加します。',
      discord: 'add_reaction',
      parameters,
      handler(args: unknown) {
        const target = parameters.parse(args);
        return { ...target, result: `✅ Reacted with ${target.emoji}` };
      },
    },
    {
      name: 'remove_reaction',
      description: '指定したメッセージから自分のリアクションを取り消します。',
      discord: 'remove_reaction',
      parameters,
      handler(args: unknown) {
        const target = parameters.parse(args);
        return { ...target, result: `✅ Removed reaction ${target.emoji}` };
      },
    },
  ];
}
