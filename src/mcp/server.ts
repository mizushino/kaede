import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { getDiscordToolContracts } from '../core/tool_contract.js';
import { areScheduleManagementToolsEnabled } from '../core/tool_features.js';
import { invokeBridge, type Invoke } from './bridge.js';

// Standalone use only. An SDK-launched proxy must never select or read a bot env file.
async function standalone(): Promise<Invoke> {
  const { runtimeConfig, loadBotEnvironment } = await import('../core/config.js');
  loadBotEnvironment();
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) throw new Error('DISCORD_BOT_TOKEN is not set');
  const { Client, GatewayIntentBits } = await import('discord.js');
  const { createTools } = await import('./tools.js');
  const { FunctionService } = await import('../core/function_service.js');
  const { functionsPath } = await import('../core/workspace_paths.js');
  const { join } = await import('node:path');
  const { workspace, config } = runtimeConfig();
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMessageReactions] });
  const ready = new Promise<void>(resolve => client.once('clientReady', () => resolve()));
  await client.login(token);
  await ready;
  process.stdin.once('end', () => void client.destroy());
  const scheduler = areScheduleManagementToolsEnabled()
    ? (await import('../core/scheduler.js')).Scheduler.forManagement(join(config, 'schedules.json')) : undefined;
  return createTools(client, scheduler, new FunctionService(functionsPath(workspace)));
}

async function run() {
  const remote = process.argv[2] === '--bridge';
  const invoke: Invoke = remote ? (name, args) => invokeBridge(name, args) : await standalone();
  const server = new Server({name: 'kaede-mcp', version: '1.0.0'}, {capabilities:{tools:{}}});
  const tools = getDiscordToolContracts();
  server.setRequestHandler(ListToolsRequestSchema, async () => ({tools}));
  server.setRequestHandler(CallToolRequestSchema, async ({params}) => {
    if (!tools.some(tool => tool.name === params.name)) throw new McpError(ErrorCode.MethodNotFound, 'Unknown tool');
    try {
      return await invoke(params.name, params.arguments, process.env.KAEDE_SESSION_KEY || '') as {content: {type:'text';text:string}[]};
    } catch {
      throw new McpError(ErrorCode.InternalError, 'Discord tool failed. Check parameters and permissions.');
    }
  });
  await server.connect(new StdioServerTransport());
}

run().catch(() => {
  console.error('[MCP] Failed to start');
  process.exit(1);
});
