import { useEffect } from "react";

type UnloadBlocker = () => boolean;

export interface UnloadBlockerOptions {
  /**
   * When true, defers automatic background reloads (such as after an app update) without
   * prompting on manual tab close (for example, short keepalive-flushed text drafts).
   */
  autoReloadOnly?: boolean;
}

interface RegisteredUnloadBlocker {
  shouldBlock: UnloadBlocker;
  autoReloadOnly: boolean;
}

const blockers = new Set<RegisteredUnloadBlocker>();

/** Registers a check that returns `true` when closing or reloading the window would lose work. */
export function registerUnloadBlocker(
  shouldBlock: UnloadBlocker,
  options?: UnloadBlockerOptions,
): () => void {
  const entry: RegisteredUnloadBlocker = {
    shouldBlock,
    autoReloadOnly: Boolean(options?.autoReloadOnly),
  };
  blockers.add(entry);
  return () => {
    blockers.delete(entry);
  };
}

function hasBeforeUnloadBlocker(): boolean {
  for (const { shouldBlock, autoReloadOnly } of blockers) {
    if (!autoReloadOnly && shouldBlock()) return true;
  }
  return false;
}

/** True when anything registered here holds unsaved work that would be lost on reload or quit. */
export function hasUnloadBlocker(): boolean {
  for (const { shouldBlock } of blockers) {
    if (shouldBlock()) return true;
  }
  return false;
}

/** Asks before closing or reloading while `isDirty` is true. */
export function useWarnBeforeUnload(isDirty: boolean): void {
  useEffect(() => {
    if (!isDirty) return;
    return registerUnloadBlocker(() => true);
  }, [isDirty]);
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (event) => {
    if (hasBeforeUnloadBlocker()) event.preventDefault();
  });
}
