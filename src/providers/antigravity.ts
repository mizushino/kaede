import { existsSync } from 'node:fs';
import path from 'node:path';
import { AcpProvider, listAcpModels } from './acp.js';

export function resolveAntigravityCommand(env = process.env): string {
  const command = env.ANTIGRAVITY_COMMAND?.trim();
  if (command) return /[\\/]/.test(command) ? path.resolve(command) : command;
  const local = path.resolve('.kaede', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
  return existsSync(local) ? local : 'agy';
}

export function buildAntigravityArgs(env = process.env): string[] {
  const args = env.ANTIGRAVITY_ARGS?.trim().split(/\s+/).filter(Boolean) ?? [];
  return args[0] === 'acp' ? args : ['acp', ...args];
}

export class AntigravityCodeProvider extends AcpProvider {
  readonly name = 'antigravity';

  static listModels(options: { workspaceDir?: string } = {}) {
    return listAcpModels({
      command: resolveAntigravityCommand(),
      args: buildAntigravityArgs(),
      env: { ...process.env as Record<string, string> },
      cwd: path.resolve(options.workspaceDir || process.cwd()),
      logTag: 'antigravity',
    });
  }

  protected getIcon(): string { return '🔷'; }
  protected getDisplayName(): string { return 'Antigravity CLI'; }
  override getRuntimeLabel(): string { return 'Antigravity CLI (ACP)'; }
  protected resolveCommand(): string { return resolveAntigravityCommand(); }
  protected buildArgs(): string[] { return buildAntigravityArgs(); }
  protected getStateSubdir(): string { return 'antigravity-sessions'; }

  protected override getApprovalMode(): string {
    return process.env.ANTIGRAVITY_APPROVAL_MODE?.trim() ?? '';
  }
}
