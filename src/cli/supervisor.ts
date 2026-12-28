import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { botId, listBots, resolveBotEnv, systemEnvironment } from '../core/config.js';
import { isAdmin } from '../security/admin.js';

export const SWITCH_EXIT = 75;
export const workerArgument = '--kaede-worker';
const request = z.strictObject({
  target: z.union([z.literal(''), z.string().regex(botId)]),
  userId: z.string().regex(/^\d{1,20}$/),
});

// The restricted bot cannot contact the PM2 daemon. Use a per-child, already
// unlinked file, inherited as stdin because execve closes descriptors above 2.
// No workspace path is opened or trusted by the supervisor on the child's behalf.
function mailbox() {
  const file = path.join(os.tmpdir(), 'kaede-switch-' + crypto.randomUUID());
  const fd = fs.openSync(file, 'wx+', 0o600);
  try {
    fs.unlinkSync(file);
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function requestSwitch(target: string, userId: string) {
  const data = request.parse({ target, userId });
  const candidates = z.array(z.string()).parse(JSON.parse(process.env.KAEDE_BOT_LIST || '[]'));
  if (!/^\d+$/.test(process.env.pm_id ?? '') || !isAdmin(userId) || !candidates.includes(target)) {
    throw new Error('Invalid restart request');
  }
  const info = fs.fstatSync(0);
  if (!info.isFile() || info.nlink !== 0 || info.size) throw new Error('No available supervisor');
  const bytes = Buffer.from(JSON.stringify(data));
  if (fs.writeSync(0, bytes) !== bytes.length) throw new Error('Incomplete restart request');
}

function readSwitch(fd: number) {
  const bytes = Buffer.alloc(512);
  const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
  if (!size || size === bytes.length) throw new Error('Invalid restart request');
  return request.parse(JSON.parse(bytes.toString('utf8', 0, size)));
}

// PM2 owns ordinary restarts and crash recovery. Only an explicit, authorized
// switch launches another child here. A supervisor restart resets the selection
// to PM2's AGENT. Never write credentials or bot settings to the daemon.
export async function supervise(entry: string, env = process.env, cwd = process.cwd()): Promise<number> {
  if (!/^\d+$/.test(env.pm_id ?? '')) throw new Error('Expected PM2');
  const args = entry.endsWith('.ts') ? ['--import', import.meta.resolve('tsx'), entry] : [entry];
  let child: ChildProcess | undefined;
  let stopping = false;
  function stop(signal: NodeJS.Signals) {
    stopping = true;
    child?.kill(signal);
  }

  const platform = systemEnvironment(env);
  let next = env;
  const switches: number[] = [];
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    while (!stopping) {
      const current = next.AGENT?.trim() || '';
      const admins = resolveBotEnv(current, next, cwd).BOT_ADMIN_IDS;
      const fd = mailbox();
      try {
        child = spawn(process.execPath, [...args, workerArgument], {
          cwd, env: next, stdio: [fd, 'inherit', 'inherit'],
        });
        const [code] = await once(child, 'exit');
        child = undefined;
        if (stopping) return 0;
        if (code !== SWITCH_EXIT) return code ?? 1;
        const { target, userId } = readSwitch(fd);
        if (!isAdmin(userId, { BOT_ADMIN_IDS: admins }) || !listBots(cwd).includes(target)) {
          throw new Error('Switch rejected');
        }
        const now = performance.now();
        while (switches.length && switches[0] <= now - 30_000) switches.shift();
        if (switches.length >= 3) throw new Error('Too many consecutive restarts');
        switches.push(now);
        next = { ...platform, AGENT: target };
      } finally {
        fs.closeSync(fd);
      }
    }
    return 0;
  } catch {
    // Avoid logging untrusted messages, file contents, full paths or credentials.
    console.error('[BOT] Supervisor failed. Check restart permissions and bot settings.');
    return 1;
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}
