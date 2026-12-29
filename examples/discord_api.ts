import { z } from 'zod';

export const name = 'discord_api';
export const description = 'Discord REST API を使ってサーバーのロールを取得し、Bot 自身の投稿を編集します。';

export function createTools() {
  const id = z.string().regex(/^[1-9]\d{0,19}$/);
  const roles = z.object({ guildId: id });
  const edit = z.object({ channelId: id, messageId: id, content: z.string().min(1).max(2000) });
  return [
    {
      name: 'get_guild_roles',
      description: '指定したサーバーのロール一覧を取得します。',
      discord: 'api',
      parameters: roles,
      handler(args: unknown) {
        const { guildId } = roles.parse(args);
        return { method: 'GET', path: `/guilds/${guildId}/roles` };
      },
    },
    {
      name: 'edit_own_message',
      description: 'Bot 自身の投稿の本文を編集します。メンションの通知は送信しません。',
      discord: 'api',
      parameters: edit,
      handler(args: unknown) {
        const { channelId, messageId, content } = edit.parse(args);
        return {
          method: 'PATCH',
          path: `/channels/${channelId}/messages/${messageId}`,
          body: { content, allowed_mentions: { parse: [] } },
        };
      },
    },
  ];
}
