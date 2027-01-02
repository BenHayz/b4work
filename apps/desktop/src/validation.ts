import {
  type DesktopGoPlace,
  type DesktopMenuBarFocus,
  type DesktopMenuBarState,
  type DesktopMenuBarTarget,
  type DesktopMenuBarToday,
  type DesktopMenuBarTodayItem,
  type DesktopMenuBarWaitingItem,
  type DesktopSettingsChange,
  isMenuBarBadgeMode,
} from "@b4work/contracts/desktop";

const CANONICAL_MODIFIERS: Readonly<Record<string, string>> = {
  command: "command",
  cmd: "command",
  control: "control",
  ctrl: "control",
  commandorcontrol: "cmdorctrl",
  cmdorctrl: "cmdorctrl",
  alt: "alt",
  option: "alt",
  altgr: "altgr",
  shift: "shift",
  super: "super",
  meta: "super",
};

const NAMED_KEYS = new Set([
  "plus",
  "space",
  "tab",
  "capslock",
  "numlock",
  "scrolllock",
  "backspace",
  "delete",
  "insert",
  "return",
  "enter",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
  "escape",
  "esc",
  "volumeup",
  "volumedown",
  "volumemute",
  "medianexttrack",
  "mediaprevioustrack",
  "mediastop",
  "mediaplaypause",
  "printscreen",
]);

const SINGLE_PUNCTUATION_KEY_RE = /^[)!@#$%^&*(:;=<,_.\->?/~`{[\]|\\"']$/;
const ALPHANUMERIC_KEY_RE = /^[a-z0-9]$/i;
const FUNCTION_KEY_RE = /^f([1-9]|1[0-9]|2[0-4])$/i;
const NUMPAD_KEY_RE = /^num([0-9]|dec|add|sub|mult|div)$/i;
const SAFE_ITEM_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const MAX_ACCELERATOR_LEN = 128;
const MAX_COUNT = 1_000_000;
const MAX_FIND_TEXT_LEN = 1_000;
const MAX_WAITING_ITEMS = 50;
const MAX_TODAY_ITEMS = 50;
const MAX_PLACES = 200;
const MAX_SEARCH_PARAMS = 20;
const MAX_SHORT_STRING = 512;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonNegInt(value: unknown, max = MAX_COUNT): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;
}

function isValidKeyToken(token: string): boolean {
  const lower = token.toLowerCase();
  return (
    ALPHANUMERIC_KEY_RE.test(token) ||
    FUNCTION_KEY_RE.test(token) ||
    NUMPAD_KEY_RE.test(token) ||
    NAMED_KEYS.has(lower) ||
    SINGLE_PUNCTUATION_KEY_RE.test(token)
  );
}

/**
 * Validates an Electron global shortcut accelerator string (requiring at least one modifier and
 * exactly one non-modifier key, with no empty or duplicate modifier segments).
 */
export function isValidAccelerator(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_ACCELERATOR_LEN) return false;
  if (value.trim() !== value) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }

  const parts = value.split("+");
  if (parts.length < 2) return false;
  if (parts.some((part) => part.length === 0 || part.trim() !== part)) return false;

  const modifiers = parts.slice(0, -1);
  const key = parts.at(-1) ?? "";
  const seenModifiers = new Set<string>();
  for (const mod of modifiers) {
    const canonical = CANONICAL_MODIFIERS[mod.toLowerCase()];
    if (!canonical || seenModifiers.has(canonical)) return false;
    seenModifiers.add(canonical);
  }
  if (CANONICAL_MODIFIERS[key.toLowerCase()]) return false;
  return isValidKeyToken(key);
}

export function validateTheme(value: unknown): "system" | "light" | "dark" {
  if (value === "system" || value === "light" || value === "dark") return value;
  throw new Error("Invalid theme");
}

export function validateCount(value: unknown): number {
  if (!isNonNegInt(value)) throw new Error("Invalid count");
  return value;
}

export function validateItemId(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid item ID");
  const trimmed = value.trim();
  if (!SAFE_ITEM_ID_RE.test(trimmed)) throw new Error("Invalid item ID");
  return trimmed;
}

export function validateFindInPage(
  text: unknown,
  options: unknown,
): { text: string; options: { forward: boolean; isNew: boolean } } {
  if (typeof text !== "string" || text.length > MAX_FIND_TEXT_LEN) {
    throw new Error("Invalid search text");
  }
  if (options === undefined) {
    return { text, options: { forward: true, isNew: false } };
  }
  if (!isPlainRecord(options)) throw new Error("Invalid find options");
  if (options.forward !== undefined && typeof options.forward !== "boolean") {
    throw new Error("Invalid find options");
  }
  if (options.isNew !== undefined && typeof options.isNew !== "boolean") {
    throw new Error("Invalid find options");
  }
  return {
    text,
    options: {
      forward: options.forward ?? true,
      isNew: options.isNew ?? false,
    },
  };
}

export function validatePickFolderMode(mode: unknown): "copy" | "browse" {
  if (mode === undefined || mode === "copy") return "copy";
  if (mode === "browse") return "browse";
  throw new Error("Invalid folder picker mode");
}

export function validateSettingsChange(value: unknown): DesktopSettingsChange {
  if (!isPlainRecord(value)) throw new Error("Invalid settings update");
  const result: DesktopSettingsChange = {};
  if (value.opensAtLogin !== undefined) {
    if (typeof value.opensAtLogin !== "boolean") throw new Error("Invalid opensAtLogin setting");
    result.opensAtLogin = value.opensAtLogin;
  }
  if (value.addKeys !== undefined) {
    if (value.addKeys !== null && !isValidAccelerator(value.addKeys)) {
      throw new Error("Invalid shortcut keys");
    }
    result.addKeys = value.addKeys;
  }
  if (value.menuBarBadge !== undefined) {
    if (!isMenuBarBadgeMode(value.menuBarBadge)) throw new Error("Invalid menu bar badge mode");
    result.menuBarBadge = value.menuBarBadge;
  }
  return result;
}

function validateRelativePath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_SHORT_STRING ||
    !value.startsWith("/") ||
    value.startsWith("//")
  ) {
    throw new Error("Invalid route path");
  }
  return value;
}

function validateSearchRecord(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) throw new Error("Invalid search parameters");
  const entries = Object.entries(value);
  if (entries.length > MAX_SEARCH_PARAMS) throw new Error("Too many search parameters");
  const clean: Record<string, string> = {};
  for (const [key, val] of entries) {
    if (
      key.length === 0 ||
      key.length > 128 ||
      key === "__proto__" ||
      key === "constructor" ||
      key === "prototype" ||
      typeof val !== "string" ||
      val.length > MAX_SHORT_STRING
    ) {
      throw new Error("Invalid search parameter");
    }
    clean[key] = val;
  }
  return clean;
}

function validateString(value: unknown, maxLen = MAX_SHORT_STRING, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > maxLen) throw new Error("Invalid text value");
  if (!allowEmpty && value.length === 0) throw new Error("Invalid text value");
  return value;
}

function validateWaitingItem(value: unknown): DesktopMenuBarWaitingItem {
  if (!isPlainRecord(value)) throw new Error("Invalid waiting item");
  if (value.kind !== "item" && value.kind !== "proposal") throw new Error("Invalid waiting item");
  const id = validateString(value.id, 128);
  const label = validateString(value.label, MAX_SHORT_STRING, true);
  const path = value.path === undefined ? undefined : validateRelativePath(value.path);
  const search = validateSearchRecord(value.search);
  return {
    kind: value.kind,
    id,
    label,
    ...(path !== undefined ? { path } : {}),
    ...(search !== undefined ? { search } : {}),
  };
}

function validateTodayItem(value: unknown): DesktopMenuBarTodayItem {
  if (!isPlainRecord(value)) throw new Error("Invalid today item");
  return {
    id: validateString(value.id, 128),
    title: validateString(value.title, MAX_SHORT_STRING, true),
  };
}

function validateToday(value: unknown): DesktopMenuBarToday | null {
  if (value === null) return null;
  if (!isPlainRecord(value)) throw new Error("Invalid today summary");
  if (
    !isNonNegInt(value.doneCount) ||
    !isNonNegInt(value.totalCount) ||
    !isNonNegInt(value.openCount) ||
    !Array.isArray(value.nextItems) ||
    value.nextItems.length > MAX_TODAY_ITEMS
  ) {
    throw new Error("Invalid today summary");
  }
  return {
    doneCount: value.doneCount,
    totalCount: value.totalCount,
    openCount: value.openCount,
    nextItems: value.nextItems.map(validateTodayItem),
  };
}

function validateFocus(value: unknown): DesktopMenuBarFocus | null {
  if (value === null) return null;
  if (!isPlainRecord(value)) throw new Error("Invalid focus state");
  const id = validateString(value.id, 128);
  const label = validateString(value.label, MAX_SHORT_STRING, true);
  const startedAt = validateString(value.startedAt, 64);
  if (Number.isNaN(Date.parse(startedAt))) throw new Error("Invalid focus start time");

  const plannedMinutes = value.plannedMinutes;
  if (
    plannedMinutes !== null &&
    (typeof plannedMinutes !== "number" ||
      !Number.isFinite(plannedMinutes) ||
      plannedMinutes < 0 ||
      plannedMinutes > 24 * 60)
  ) {
    throw new Error("Invalid focus duration");
  }

  let status: "running" | "paused" | undefined;
  if (value.status !== undefined) {
    if (value.status !== "running" && value.status !== "paused") {
      throw new Error("Invalid focus status");
    }
    status = value.status;
  }

  let pausedAt: string | null | undefined;
  if (value.pausedAt !== undefined) {
    if (value.pausedAt !== null) {
      const str = validateString(value.pausedAt, 64);
      if (Number.isNaN(Date.parse(str))) throw new Error("Invalid focus pause time");
      pausedAt = str;
    } else {
      pausedAt = null;
    }
  }

  let pausedMs: number | undefined;
  if (value.pausedMs !== undefined) {
    if (
      typeof value.pausedMs !== "number" ||
      !Number.isFinite(value.pausedMs) ||
      value.pausedMs < 0
    ) {
      throw new Error("Invalid focus paused duration");
    }
    pausedMs = value.pausedMs;
  }

  let checkedInAt: string | null | undefined;
  if (value.checkedInAt !== undefined) {
    if (value.checkedInAt !== null) {
      const str = validateString(value.checkedInAt, 64);
      if (Number.isNaN(Date.parse(str))) throw new Error("Invalid focus check-in time");
      checkedInAt = str;
    } else {
      checkedInAt = null;
    }
  }

  return {
    id,
    label,
    startedAt,
    plannedMinutes,
    ...(status !== undefined ? { status } : {}),
    ...(pausedAt !== undefined ? { pausedAt } : {}),
    ...(pausedMs !== undefined ? { pausedMs } : {}),
    ...(checkedInAt !== undefined ? { checkedInAt } : {}),
  };
}

function validateGoPlace(value: unknown): DesktopGoPlace {
  if (!isPlainRecord(value)) throw new Error("Invalid Go menu place");
  const id = validateString(value.id, 128);
  const name = validateString(value.name, MAX_SHORT_STRING);
  const path = validateRelativePath(value.path);
  const search = validateSearchRecord(value.search);
  let key: string | undefined;
  if (value.key !== undefined) {
    key = validateString(value.key, 16);
  }
  if (value.section !== "pages" && value.section !== "spaces" && value.section !== "bottom") {
    throw new Error("Invalid Go menu section");
  }
  return {
    id,
    name,
    path,
    ...(search !== undefined ? { search } : {}),
    ...(key !== undefined ? { key } : {}),
    section: value.section,
  };
}

function validateOverflowTarget(value: unknown): DesktopMenuBarTarget | undefined {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) throw new Error("Invalid waiting overflow target");
  const path = validateRelativePath(value.path);
  const search = validateSearchRecord(value.search);
  return {
    path,
    ...(search !== undefined ? { search } : {}),
  };
}

export function validateMenuBarState(value: unknown): DesktopMenuBarState {
  if (!isPlainRecord(value)) throw new Error("Invalid menu bar state");
  if (!isNonNegInt(value.waitingCount)) throw new Error("Invalid waiting count");
  if (!Array.isArray(value.waitingItems) || value.waitingItems.length > MAX_WAITING_ITEMS) {
    throw new Error("Invalid waiting items");
  }
  if (typeof value.todayEnabled !== "boolean") throw new Error("Invalid today flag");
  if (!Array.isArray(value.places) || value.places.length > MAX_PLACES) {
    throw new Error("Invalid Go menu places");
  }
  const waitingOverflowTarget = validateOverflowTarget(value.waitingOverflowTarget);
  return {
    waitingCount: value.waitingCount,
    waitingItems: value.waitingItems.map(validateWaitingItem),
    ...(waitingOverflowTarget !== undefined ? { waitingOverflowTarget } : {}),
    todayEnabled: value.todayEnabled,
    today: validateToday(value.today),
    focus: validateFocus(value.focus),
    places: value.places.map(validateGoPlace),
  };
}
