import { useEffect } from "react";

type UnloadBlocker = () => boolean;

const blockers = new Set<UnloadBlocker>();

/** Registers a check that returns `true` when closing or reloading the window would lose work. */
export function registerUnloadBlocker(shouldBlock: UnloadBlocker): () => void {
  blockers.add(shouldBlock);
  return () => {
    blockers.delete(shouldBlock);
  };
}

/** True when anything registered here holds unsaved work that would be lost on reload or quit. */
export function hasUnloadBlocker(): boolean {
  for (const shouldBlock of blockers) {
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
    if (hasUnloadBlocker()) event.preventDefault();
  });
}
