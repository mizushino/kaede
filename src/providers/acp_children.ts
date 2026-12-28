import type { ChildProcessWithoutNullStreams } from 'node:child_process';

const liveAcpChildren = new Set<ChildProcessWithoutNullStreams>();
let killAllHookInstalled = false;

function installKillAllHook(): void {
  if (killAllHookInstalled) return;
  killAllHookInstalled = true;
  const killAll = () => {
    for (const child of liveAcpChildren) {
      killProcessGroup(child, 'SIGKILL');
    }
    liveAcpChildren.clear();
  };
  process.on('exit', killAll);
}

export function trackAcpChild(child: ChildProcessWithoutNullStreams): void {
  installKillAllHook();
  liveAcpChildren.add(child);
}

export function untrackAcpChild(child: ChildProcessWithoutNullStreams): void {
  liveAcpChildren.delete(child);
}

/** Force-kill every tracked ACP child and its pgroup. Used on hard shutdown. */
export function killAllAcpChildren(): void {
  for (const child of liveAcpChildren) {
    killProcessGroup(child, 'SIGKILL');
  }
  liveAcpChildren.clear();
}

/**
 * Send a signal to the child's whole process group when possible (so MCP
 * servers / grandchildren spawned by the ACP CLI are also killed). Falls back
 * to a direct child kill when the pgroup is unknown.
 */
export function killProcessGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (!child.pid || child.exitCode !== null || child.killed) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* ignore */ }
  }
}
