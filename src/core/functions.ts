import { defineTool, type Tool } from '@github/copilot-sdk';
import { FunctionService } from './function_service.js';
import type { ActiveRequest } from './queue_state.js';
import { logger } from './logger.js';
import { getDiscordToolContracts } from './tool_contract.js';
import { areFunctionManagementToolsEnabled, FUNCTION_MANAGEMENT_TOOL_NAMES } from './tool_features.js';

/** Copilot adapter. Workspace code never receives the provider context. */
export class FunctionLoader {
  private readonly service: FunctionService;

  constructor(functionsDir: string, private readonly current?: () => ActiveRequest | undefined) {
    this.service = new FunctionService(functionsDir);
  }

  async loadTools(_ctx: unknown): Promise<Tool[]> {
    if (!areFunctionManagementToolsEnabled()) return [];
    const tools: Tool[] = [];
    const reserved = new Set(getDiscordToolContracts().map(t => t.name));
    for (const { file } of await this.service.list()) {
      try {
        for (const { name, description, parameters } of await this.service.describe(file)) {
          if (reserved.has(name)) continue;
          reserved.add(name);
          tools.push(defineTool(name, {
            description, parameters,
            handler: args => this.service.run(file, name, args as Record<string, unknown>, this.current?.()),
          }));
        }
      } catch {
        logger.warn(`[functions] Unable to inspect ${file} in isolated worker`);
      }
    }
    return tools;
  }

  createTools(_ctx: unknown): Tool[] {
    if (!areFunctionManagementToolsEnabled()) return [];
    const names = new Set<string>(FUNCTION_MANAGEMENT_TOOL_NAMES);
    return getDiscordToolContracts().filter(tool => names.has(tool.name)).map(tool =>
      defineTool(tool.name, {
        description: tool.description,
        parameters: tool.inputSchema,
        handler: async args => {
          try { return await this.service.invoke(tool.name, args, this.current?.()); }
          catch (error) {
            const message = error instanceof Error ? error.message : 'Function operation failed';
            return { resultType: 'failure', textResultForLlm: message, error: message };
          }
        },
      }));
  }
}
