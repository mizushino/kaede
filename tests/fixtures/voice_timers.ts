import type { TestContext } from 'node:test';

export function mockRefreshableTimers(t: TestContext) {
  // Node's mocked Timeout.refresh() is a no-op. Reschedule on the same fake
  // clock so the idle, preview and utterance deadlines can move independently.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const schedule = setTimeout, cancel = clearTimeout;
  const pending = new Map<NodeJS.Timeout, NodeJS.Timeout>();
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay: number) => {
    const handle = schedule(callback, delay);
    handle.refresh = () => {
      cancel(pending.get(handle) ?? handle);
      pending.set(handle, schedule(callback, delay));
      return handle;
    };
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle: NodeJS.Timeout) => cancel(pending.get(handle) ?? handle));
}
