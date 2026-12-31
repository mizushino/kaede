import { z } from 'zod';
import { OperatorError } from './dialog.js';

const userId = z.string().regex(/^[1-9]\d{0,19}$/);
// A team application's owner field can refer to a synthetic user.
const application = z.union([
  z.object({ team: z.object({ owner_user_id: userId }) }),
  z.object({ team: z.null().optional(), owner: z.object({ id: userId }) }),
]);

export async function discordOwnerId(token: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch('https://discord.com/api/v10/applications/@me', {
      headers: {
        Authorization: 'Bot ' + token,
        'User-Agent': 'DiscordBot (https://github.com/mizushino/kaede, 1.0.0)',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new OperatorError('Discord に接続できませんでした。通信環境を確認して、もう一度セットアップしてください。');
  }
  if (response.status === 401) {
    throw new OperatorError('Discord Bot トークンが無効です。トークンを確認して、もう一度セットアップしてください。');
  }
  if (response.ok) {
    const app = application.safeParse(await response.json().catch(() => undefined)).data;
    if (app) return app.team ? app.team.owner_user_id : app.owner.id;
  }
  throw new OperatorError('Discord アプリの所有者を確認できませんでした。時間をおいて、もう一度セットアップしてください。');
}
