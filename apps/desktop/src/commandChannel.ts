import type { DesktopCommand } from "@b4work/contracts/desktop";

/** Minimal IPC event source used by the preload bridge (kept free of Node imports for sandboxed preloads). */
export interface CommandIpcSource {
  on(channel: string, listener: (event: unknown, command: DesktopCommand) => void): void;
}

const MAX_PENDING_COMMANDS = 50;

/**
 * Buffers incoming desktop `"command"` IPC messages from preload init until a renderer listener
 * registers, then drains them once in FIFO order so cold-start and unmounted `b4work://` deep
 * links are never silently dropped before React mounts.
 */
export function createCommandChannel(ipc: CommandIpcSource): {
  onCommand(listener: (command: DesktopCommand) => void): () => void;
} {
  const listeners = new Set<(command: DesktopCommand) => void>();
  const pending: DesktopCommand[] = [];

  ipc.on("command", (_event, command) => {
    if (listeners.size === 0) {
      if (pending.length >= MAX_PENDING_COMMANDS) pending.shift();
      pending.push(command);
      return;
    }
    for (const listener of [...listeners]) {
      listener(command);
    }
  });

  return {
    onCommand(listener) {
      listeners.add(listener);
      if (pending.length > 0) {
        // Clear the queue before invoking so re-subscribes or throws never replay old commands.
        const queued = pending.splice(0, pending.length);
        for (const command of queued) {
          if (!listeners.has(listener)) break;
          listener(command);
        }
      }
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
