import { isApplePlatform, shortcutLabel } from "./platform.ts";

interface Shortcut {
  does: string;
  /** Each of these does it. "mod" is ⌘ on Apple devices and Ctrl everywhere else. */
  keys: readonly string[];
  /** Keys that people expect on Windows and Linux. */
  notOnApple?: readonly string[];
}

/** The keys that work on every page. The keyboard, their list and the search window go by this. */
export const SHORTCUTS = {
  search: { does: "Search, or go somewhere", keys: ["mod+K", "/"] },
  add: { does: "Add an item", keys: ["C"] },
  undo: { does: "Undo the last change", keys: ["mod+Z"] },
  redo: { does: "Redo it", keys: ["mod+shift+Z"], notOnApple: ["mod+Y"] },
  sidebar: { does: "Show or hide the sidebar", keys: ["mod+\\"] },
  help: { does: "Show these shortcuts", keys: ["?"] },
} as const satisfies Record<string, Shortcut>;

export type ShortcutId = keyof typeof SHORTCUTS;

function keysOf(id: ShortcutId): readonly string[] {
  const { keys, notOnApple = [] }: Shortcut = SHORTCUTS[id];
  return isApplePlatform() ? keys : [...keys, ...notOnApple];
}

/** The same keys, the way they are written on the keyboard in front of this person. */
export function keyLabels(id: ShortcutId): string[] {
  return keysOf(id).map((shortcut) => {
    const { key, needsMod, needsShift } = readShortcut(shortcut);
    return needsMod ? shortcutLabel(key, { shift: needsShift }) : key;
  });
}

/** The first of them, where there is only room for one. */
export const keyLabel = (id: ShortcutId): string => keyLabels(id)[0] ?? "";

function readShortcut(shortcut: string) {
  const parts = shortcut.split("+");
  return {
    key: parts.at(-1) ?? "",
    needsMod: parts.includes("mod"),
    needsShift: parts.includes("shift"),
  };
}

/** Whether ⌘ is held down on an Apple device, or Ctrl elsewhere, and not the other one as well. */
export function hasMod(event: Pick<KeyboardEvent, "metaKey" | "ctrlKey">): boolean {
  const { metaKey, ctrlKey } = event;
  return isApplePlatform() ? metaKey && !ctrlKey : ctrlKey && !metaKey;
}

/** Which of the shortcuts someone pressed. */
export function shortcutOf(event: KeyboardEvent): ShortcutId | undefined {
  if (event.altKey) return undefined;
  const ids = Object.keys(SHORTCUTS) as ShortcutId[];
  return ids.find((id) =>
    keysOf(id).some((shortcut) => {
      const { key, needsMod, needsShift } = readShortcut(shortcut);
      if (event.key.toLowerCase() !== key.toLowerCase()) return false;
      // "?" needs Shift on most keyboards, and "/" on some
      if (!needsMod) return !event.metaKey && !event.ctrlKey;
      return hasMod(event) && event.shiftKey === needsShift;
    }),
  );
}
