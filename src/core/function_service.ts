import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { describeFunction, MAX_FUNCTION_BYTES, runIsolatedFunction } from '../security/function_runner.js';
import { growthEnabled } from './config.js';
import type { ActiveRequest } from './queue_state.js';
import { runDiscordOperation } from './discord_api.js';
import { failedResult, FunctionVerificationError, verifyDiscordSkill, verifyFunction } from './function_verification.js';
import { areFunctionManagementToolsEnabled } from './tool_features.js';
import { storageRoot, workspacePath } from './workspace_paths.js';

const fileName = z.object({ filename: z.string() });
const writeFileArgs = fileName.extend({ content: z.string() });
const invokeArgs = fileName.extend({
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()).optional(),
});
const verifyArgs = invokeArgs.extend({
  expected: z.union([z.strictObject({ discord: z.unknown() }), z.strictObject({ result: z.unknown() })]),
});
const extension = /\.(ts|js|mjs)$/;

export interface FunctionInfo {
  file: string;
  name?: string;
  description?: string;
}

/** The same file checks, CRUD and isolated runtime for Discord, Copilot and MCP. */
export class FunctionService {
  readonly functionsDir: string;

  constructor(functionsDir: string) {
    this.functionsDir = storageRoot(functionsDir);
  }

  private checkDirectory(): string {
    if (!areFunctionManagementToolsEnabled()) throw new Error('Function tools disabled');
    return storageRoot(this.functionsDir);
  }

  private file(filename: string) {
    if (!extension.test(filename) || /[\\/\x00-\x1f]/.test(filename)) throw new Error('Invalid function filename');
    return workspacePath(this.checkDirectory(), filename);
  }

  async list(): Promise<FunctionInfo[]> {
    const files = await readdir(this.checkDirectory()).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const functions: FunctionInfo[] = [];
    for (const file of files.sort()) {
      if (!extension.test(file)) continue;
      try {
        const source = await this.read(file);
        functions.push({
          file,
          name: source.match(/export\s+const\s+name\s*=\s*['"`]([^'"`]+)['"`]/)?.[1],
          description: source.match(/export\s+const\s+description\s*=\s*['"`]([^'"`]+)['"`]/)?.[1],
        });
      } catch { /* Unreadable files and links are not valid functions. */ }
    }
    return functions;
  }

  async resolve(name: string): Promise<string | null> {
    const names = [name, name + '.ts', name + '.js', name + '.mjs'];
    const files = new Set((await this.list()).map(item => item.file));
    return names.find(candidate => files.has(candidate)) ?? null;
  }

  async read(filename: string): Promise<string> {
    const handle = await open(this.file(filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > MAX_FUNCTION_BYTES) throw new Error('Invalid or oversized function');
      return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  }

  async write(filename: string, content: string): Promise<string> {
    if (Buffer.byteLength(content) > MAX_FUNCTION_BYTES) throw new Error('Function too large');
    const target = this.file(filename);
    await mkdir(this.functionsDir, { recursive: true });
    const temp = workspacePath(this.functionsDir, '.' + randomUUID() + '.tmp');
    try {
      await writeFile(temp, content, { flag: 'wx', mode: 0o600 });
      await rename(temp, target);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
    return target;
  }

  async delete(filename: string): Promise<void> {
    await unlink(this.file(filename));
  }

  async describe(filename: string) {
    return describeFunction(await this.read(filename), filename.endsWith('.ts'));
  }

  async run(filename: string, tool: string, args: Record<string, unknown> = {}, request?: ActiveRequest): Promise<unknown> {
    const source = await this.read(filename);
    let fingerprint: string | undefined;
    if (growthEnabled()) {
      const { usedFunction } = await import('../growth/maintenance.js');
      fingerprint = usedFunction(this.file(filename));
    }
    let failed = true;
    try {
      // Only the selected source and arguments cross the process boundary.
      const result = await runIsolatedFunction({ source, typescript: filename.endsWith('.ts'), tool, args },
        undefined, (action, target) => runDiscordOperation(request, action, target));
      if (failedResult(result)) throw new FunctionVerificationError('Function reported a failure.');
      failed = false;
      return result;
    } finally {
      if (fingerprint) request?.functionResult?.(fingerprint, failed);
    }
  }

  async invoke(operation: string, args: unknown, request?: ActiveRequest): Promise<unknown> {
    switch (operation) {
      case 'list_funcs': return { functions: await this.list() };
      case 'read_func': return { content: await this.read(fileName.parse(args).filename) };
      case 'write_func': {
        const { filename, content } = writeFileArgs.parse(args);
        const skill = /^(reaction|edit)\.(?:ts|m?js)$/.exec(filename)?.[1];
        if (skill === 'reaction' || skill === 'edit') {
          this.file(filename);
          await verifyDiscordSkill(skill, content, filename.endsWith('.ts'), true);
        }
        return { success: true, path: await this.write(filename, content) };
      }
      case 'verify_func': {
        const { filename, tool, args: input, expected } = verifyArgs.parse(args);
        return verifyFunction(await this.read(filename), filename.endsWith('.ts'), tool, input ?? {}, expected);
      }
      case 'delete_func':
        await this.delete(fileName.parse(args).filename);
        return { success: true };
      case 'run_func': {
        const { filename, tool, args: input } = invokeArgs.parse(args);
        return this.run(filename, tool, input, request);
      }
      default: throw new Error('Unknown function operation');
    }
  }
}
