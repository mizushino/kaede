import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';

const guard = fileURLToPath(new URL('../../scripts/restrict-writes.py', import.meta.url));
const worker = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './function_worker.ts' : './function_worker.js', import.meta.url));
const dependencies = [
  worker,
  fileURLToPath(new URL('../../package.json', import.meta.url)),
  fileURLToPath(new URL('../../node_modules/zod', import.meta.url)),
];
const descriptor = z.strictObject({
  name: z.string().regex(/^[a-zA-Z][\w-]{0,63}$/),
  description: z.string().trim().min(1).max(2048),
  parameters: z.looseObject({ type: z.literal('object') }),
});
const descriptors = z.array(descriptor).max(64);
export type FunctionDescriptor = z.infer<typeof descriptor>;

export const MAX_FUNCTION_BYTES = 256 * 1024;
interface FunctionRequest {
  source: string;
  typescript: boolean;
  tool?: string;
  args?: Record<string, unknown>;
}

// Nested Landlock is necessary even when the bot is already confined. The
// outer policy intentionally lets the bot access its credentials and state.
export async function runIsolatedFunction(request: FunctionRequest, timeoutMs = 10_000,
  onDiscord?: (action: unknown, args: unknown) => Promise<unknown>): Promise<unknown> {
  if (process.platform !== 'linux') throw new Error('Function execution requires Linux with Landlock');
  const input = JSON.stringify(request);
  if (Buffer.byteLength(input) > MAX_FUNCTION_BYTES * 2) throw new Error('Function request too large');
  const policy = { roots: [], read: [...dependencies, process.execPath] };
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile('/usr/bin/python3', [
      '-I', '-S', guard, JSON.stringify(policy), process.execPath,
      '--permission', ...dependencies.map(file => '--allow-fs-read=' + file),
      '--max-old-space-size=64', '--no-warnings', worker,
    ], {
      cwd: path.dirname(worker), env: {}, encoding: 'utf8', timeout: timeoutMs,
      killSignal: 'SIGKILL', maxBuffer: MAX_FUNCTION_BYTES,
    }, (error, output) => {
      // stderr can contain function source and arguments. Never echo it.
      if (!error) resolve(output);
      else reject(new Error(error.killed ? 'Function worker exceeded limit' : 'Isolated function failed'));
    });
    // A failed startup can close the pipe before the request is written.
    child.stdin?.on('error', () => child.kill('SIGKILL'));
    child.stdin?.end(input);
  });
  let reply: { result: unknown; discord?: unknown };
  try {
    reply = JSON.parse(stdout);
    if (!Object.hasOwn(reply, 'result')) throw new Error();
  } catch {
    throw new Error('Invalid function reply');
  }
  if (!Object.hasOwn(reply, 'discord')) return reply.result;
  if (!request.tool || !onDiscord) throw new Error('Discord operation unavailable');
  return onDiscord(reply.discord, reply.result);
}

export async function describeFunction(source: string, typescript: boolean): Promise<FunctionDescriptor[]> {
  return descriptors.parse(await runIsolatedFunction({ source, typescript }, 3000));
}
