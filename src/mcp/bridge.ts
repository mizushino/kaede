import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { areFunctionManagementToolsEnabled, areScheduleManagementToolsEnabled } from '../core/tool_features.js';

const request = z.strictObject({ name: z.string(), arguments: z.unknown().optional() });
export type Invoke = (name: string, args: unknown, session: string) => Promise<unknown>;
const sessions = new Map<string, string>();
let port = 0;

// Only the bot owns the Discord connection, private config and schedule store.
// Each stdio proxy gets one random, revocable session capability.
export async function serveTools(invoke: Invoke) {
  const server = createServer(async (req, res) => {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    const session = token && sessions.get(token);
    if (!token || !session || req.method !== 'POST' || req.url !== '/') {
      res.writeHead(403).end();
      return;
    }
    try {
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) throw new Error('Request too large');
        chunks.push(chunk);
      }
      // A conversation may have closed while the proxy uploaded its arguments.
      if (sessions.get(token) !== session) {
        res.writeHead(403).end();
        return;
      }
      const call = request.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      const result = await invoke(call.name, call.arguments, session);
      if (sessions.get(token) !== session) {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch {
      res.writeHead(400).end('Invalid or failed tool call');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Cannot initialize tool bridge');
  port = address.port;
  return () => {
    sessions.clear();
    port = 0;
    server.close();
    server.closeAllConnections();
  };
}

export function forgetTools(session: string) {
  for (const [token, key] of sessions) if (key === session) sessions.delete(token);
}

export function discordMcp(session: string) {
  let token = [...sessions].find(([, key]) => key === session)?.[0];
  if (!token) {
    token = randomUUID();
    sessions.set(token, session);
  }
  const ts = import.meta.url.endsWith('.ts');
  const script = fileURLToPath(new URL(ts ? './server.ts' : './server.js', import.meta.url));
  return {
    command: process.execPath,
    args: [...(ts ? ['--import', import.meta.resolve('tsx')] : []), script, '--bridge'],
    env: {
      KAEDE_MCP_PORT: String(port), KAEDE_MCP_TOKEN: token,
      ENABLE_FUNCTION_TOOLS: areFunctionManagementToolsEnabled() ? '1' : '0',
      ENABLE_SCHEDULE_TOOLS: areScheduleManagementToolsEnabled() ? '1' : '0',
    },
  };
}

export async function invokeBridge(name: string, args: unknown, env = process.env) {
  const port = Number(env.KAEDE_MCP_PORT);
  if (!Number.isInteger(port) || !port || !env.KAEDE_MCP_TOKEN) throw new Error('Missing tool bridge');
  const response = await fetch('http://127.0.0.1:' + port, {
    method: 'POST', redirect: 'error',
    headers: { authorization: 'Bearer ' + env.KAEDE_MCP_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ name, arguments: args }),
  });
  if (!response.ok) throw new Error('Discord tool request rejected or failed');
  return response.json();
}
