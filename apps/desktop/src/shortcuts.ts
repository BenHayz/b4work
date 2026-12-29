import { USUAL_ADD_KEYS } from "@b4work/contracts/desktop";
import type { Stored } from "./store.ts";
import { isValidAccelerator } from "./validation.ts";

export interface GlobalShortcutLike {
  register(accelerator: string, callback: () => void): boolean;
  isRegistered(accelerator: string): boolean;
  unregisterAll(): void;
}

export interface ShortcutStoreLike {
  read(): Stored;
  change(change: Partial<Stored>): void;
}

/**
 * Safely manages the global "Add an Item" shortcut: wraps Electron's `globalShortcut` APIs in
 * `try/catch`, tests new accelerators before persisting them, and recovers malformed stored
 * shortcuts on startup instead of crash-looping `B4Work.app`.
 */
export function createShortcutController(deps: {
  globalShortcut: GlobalShortcutLike;
  store: ShortcutStoreLike;
  onTrigger: () => void;
  onDisplayKeys: (keys: string | null) => void;
}) {
  const { globalShortcut, store, onTrigger, onDisplayKeys } = deps;

  function tryRegister(keys: string | null): boolean {
    if (keys !== null && !isValidAccelerator(keys)) return false;
    try {
      globalShortcut.unregisterAll();
    } catch {
      // Continue with registration attempt even if unregisterAll threw
    }
    if (keys !== null) {
      try {
        globalShortcut.register(keys, onTrigger);
      } catch {
        return false;
      }
    }
    onDisplayKeys(keys);
    return true;
  }

  return {
    /** Applies the stored shortcut on startup, falling back to `USUAL_ADD_KEYS` or `null` on failure. */
    applyInitial(): void {
      const initial = store.read().addKeys;
      if (tryRegister(initial)) return;

      const fallback =
        initial !== USUAL_ADD_KEYS && tryRegister(USUAL_ADD_KEYS) ? USUAL_ADD_KEYS : null;
      if (fallback === null) tryRegister(null);
      store.change({ addKeys: fallback });
    },

    /**
     * Validates and registers `nextKeys` BEFORE writing to `store`. Restores the previous shortcut
     * and throws if Electron rejects `nextKeys`.
     */
    update(nextKeys: string | null): void {
      if (nextKeys !== null && !isValidAccelerator(nextKeys)) {
        throw new Error("Invalid shortcut keys");
      }
      const previous = store.read().addKeys;
      if (!tryRegister(nextKeys)) {
        // Restore the prior working shortcut (or clear it) without mutating stored settings
        if (!tryRegister(previous)) tryRegister(null);
        throw new Error("Invalid shortcut keys");
      }
      store.change({ addKeys: nextKeys });
      onDisplayKeys(store.read().addKeys);
    },

    /** Checks whether `keys` is currently registered without throwing on malformed input. */
    isRegistered(keys: string | null): boolean {
      if (!keys || !isValidAccelerator(keys)) return false;
      try {
        return globalShortcut.isRegistered(keys);
      } catch {
        return false;
      }
    },
  };
}
