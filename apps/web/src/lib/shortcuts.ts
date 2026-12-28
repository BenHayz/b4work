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
  sidebar: { does: "Show or hide the sidebar", keys: ["mod+\\", "mod+B"] },
  help: { does: "Show these shortcuts", keys: ["?"] },
} as const satisfies Record<string, Shortcut>;

export type ShortcutId = keyof typeof SHORTCUTS;

export type ShortcutKeyEvent = Pick<
  KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
> & {
  getModifierState?: KeyboardEvent["getModifierState"];
};

/** Punctuation shortcuts that require Option or AltGr on many European keyboards. */
const ALT_CHARACTERS = new Set(["[", "]", "\\"]);
/** Plain (non-Cmd/Ctrl) shortcuts that may require Option or AltGr to produce. */
const PLAIN_ALT_CHARACTERS = new Set(["[", "]"]);

const MODIFIER_OR_IME_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Dead",
  "Process",
  "Unidentified",
]);

const CODE_TO_PUNCTUATION: Readonly<Record<string, string>> = {
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
};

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

/**
 * Whether `AltGr` is active on this event. On Windows, browsers report `AltGr` as
 * `ctrlKey && altKey && !metaKey` (often alongside `getModifierState("AltGraph")`).
 */
export function isAltGraphEvent(event: ShortcutKeyEvent): boolean {
  if (event.getModifierState?.("AltGraph")) return true;
  return event.ctrlKey && event.altKey && !event.metaKey && !isApplePlatform();
}

/**
 * Whether this event is a plain (non-Cmd/Ctrl) key press that can trigger a single-key shortcut
 * or should pause while a text field is focused or just vanished.
 *
 * Allows Option / AltGr (including Windows `Ctrl+Alt`) only when it literally produced `[` or `]`.
 */
export function isPlainShortcutEvent(event: ShortcutKeyEvent): boolean {
  if (PLAIN_ALT_CHARACTERS.has(event.key)) {
    return !event.metaKey && (!event.ctrlKey || isAltGraphEvent(event));
  }
  return !event.metaKey && !event.ctrlKey && !event.altKey && !isAltGraphEvent(event);
}

/**
 * Resolves the logical shortcut key for `event`, independent of keyboard layout:
 * - ASCII Latin letters (`a`–`z`) match `event.key.toLowerCase()` so QWERTZ, AZERTY, and Dvorak
 *   follow what is printed on the key.
 * - Other printable ASCII characters (`0`–`9`, `[`, `]`, `\`, `/`, `?`, `" "`, …) and ASCII named
 *   keys (`ArrowLeft`, `PageUp`, `Enter`, `Escape`, …) keep `event.key`.
 * - Non-ASCII keys (Russian, Ukrainian, Greek, Hebrew, Arabic, …) fall back to the physical key
 *   in `event.code` (`KeyA`–`KeyZ` → `'a'`–`'z'`, non-Latin `BracketLeft`/`BracketRight`/
 *   `Backslash` → `'['`/`']'`/`'\\'` without Shift, and non-ASCII decimal digits on
 *   `Digit0`–`Digit9` → `'0'`–`'9'`).
 *
 * Returns `undefined` for modifier/IME/dead keys or when Option/Alt/AltGr is held without
 * literally producing `[`, `]`, or `\`.
 */
export function resolveShortcutKey(event: ShortcutKeyEvent): string | undefined {
  const { key, code = "" } = event;
  if (!key || MODIFIER_OR_IME_KEYS.has(key)) return undefined;

  if (ALT_CHARACTERS.has(key)) return key;

  // Option / Alt / AltGr is only allowed when it literally produced `[`, `]`, or `\`.
  if (event.altKey || isAltGraphEvent(event)) return undefined;

  if (/^[a-z]$/i.test(key)) return key.toLowerCase();
  if (/^[ -~]$/.test(key)) return key;
  if (/^[A-Za-z][A-Za-z0-9]+$/.test(key)) return key;

  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^\p{Nd}$/u.test(key) && /^Digit[0-9]$/.test(code)) return code.slice(5);

  const punctuation = CODE_TO_PUNCTUATION[code];
  if (punctuation && !event.shiftKey && !/\p{Script=Latin}/u.test(key)) return punctuation;

  return undefined;
}

/**
 * Resolves the logical key for a plain (non-Cmd/Ctrl) shortcut press, or `undefined` when
 * disallowed modifiers are held.
 */
export function plainShortcutKey(event: ShortcutKeyEvent): string | undefined {
  if (!isPlainShortcutEvent(event)) return undefined;
  return resolveShortcutKey(event);
}

/**
 * Matches `event` against a single shortcut descriptor such as `"C"`, `"["`, `"/"`, `"?"`,
 * `"mod+K"`, `"mod+shift+Z"`, `"mod+\\"`, `"mod+B"`, `"shift+ArrowLeft"`, or `"PageUp"`.
 */
export function matchesShortcut(event: ShortcutKeyEvent, shortcut: string): boolean {
  const { key, needsMod, needsShift } = readShortcut(shortcut);
  const resolved = resolveShortcutKey(event);
  if (!resolved) return false;

  const isNamedKey = /^[A-Za-z][A-Za-z0-9]+$/.test(key);
  const target = isNamedKey ? key : key.toLowerCase();
  if (resolved !== target) return false;

  const isLiteralAltChar = ALT_CHARACTERS.has(event.key) && target === event.key;

  if (needsMod) {
    if (!hasMod(event)) return false;
    // Allow Shift / Option / AltGr when the keyboard layout needed them to produce `\`.
    if (isLiteralAltChar) return true;
    return event.shiftKey === needsShift;
  }

  if (!isPlainShortcutEvent(event)) return false;
  if (needsShift) return event.shiftKey;
  if (isNamedKey) return !event.shiftKey;
  return true;
}

/**
 * Whether a matched global shortcut should yield while a text input or rich-text editor has focus:
 * - Undo/Redo yield so text fields keep their own undo stack.
 * - `mod+B` yields so rich-text editors keep `⌘B` / `Ctrl+B` for bold.
 * - `AltGr+\` yields so Windows/Linux keyboards that require AltGr for `\` can type `\`.
 */
export function yieldsToTextEditor(id: ShortcutId, event: ShortcutKeyEvent): boolean {
  if (id === "undo" || id === "redo") return true;
  if (id === "sidebar") {
    return matchesShortcut(event, "mod+B") || isAltGraphEvent(event);
  }
  return false;
}

/** Which of the shortcuts someone pressed. */
export function shortcutOf(event: ShortcutKeyEvent): ShortcutId | undefined {
  const ids = Object.keys(SHORTCUTS) as ShortcutId[];
  return ids.find((id) => keysOf(id).some((shortcut) => matchesShortcut(event, shortcut)));
}
