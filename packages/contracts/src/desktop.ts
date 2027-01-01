// What the desktop app and the pages in its windows tell each other. A page finds the app under
// `window.b4workDesktop`, which isn't there in a browser.

import { computeFocusState, type FocusTiming, isFocusSessionPaused } from "./focus.ts";
import { stripTrackingParams, validateItemLinkUrl } from "./itemLinks.ts";
import { cleanLine, cleanText } from "./text.ts";

/** What the number next to the menu bar icon counts when no focus timer is running. */
export type MenuBarBadgeMode = "waiting" | "today" | "none";

export interface DesktopCaptureDraft {
  text: string;
  url?: string;
  notes?: string;
}

/**
 * What the menus of the app ask a page for, or an item / page to open. The small window for a new
 * item gets "add" whenever it opens, or `{ add }` when opened from a `b4work://add` link.
 */
export type DesktopCommand =
  | "add"
  | "search"
  | "find"
  | "findNext"
  | "findPrevious"
  | "undo"
  | "redo"
  | "sidebar"
  | "help"
  | "settings"
  | "focusOpen"
  | "focusStart"
  | "focusPause"
  | "focusResume"
  | "focusExtend5"
  | "focusStop"
  | { item: string }
  | { navigate: { path: string; search?: Record<string, string> } }
  | { add: DesktopCaptureDraft };

export interface DesktopFindResult {
  activeMatch: number;
  matches: number;
}

export interface DesktopSettings {
  /** Whether the app opens at login. "blocked" while the user still has to allow it in macOS. */
  atLogin: "on" | "off" | "blocked";
  /** What to press in any app to add an item, written like `USUAL_ADD_KEYS`. Null for nothing. */
  addKeys: string | null;
  /** Another app has these keys already. */
  areAddKeysTaken: boolean;
  /** What the number beside the menu bar icon counts while no focus timer runs. */
  menuBarBadge: MenuBarBadgeMode;
}

/** What to change, and the rest stays as it is. */
export interface DesktopSettingsChange {
  opensAtLogin?: boolean;
  addKeys?: string | null;
  menuBarBadge?: MenuBarBadgeMode;
}

export interface DesktopMenuBarWaitingItem {
  kind: "item" | "proposal";
  id: string;
  /** Single-line menu entry, e.g. "Fence: 20 or 30 metres?" or "Approve: Delete 12 items". */
  label: string;
  /** Target route for approvals (e.g. "/agents" or "/s/work"). */
  path?: string;
  search?: Record<string, string>;
}

export interface DesktopMenuBarTodayItem {
  id: string;
  title: string;
}

export interface DesktopMenuBarToday {
  doneCount: number;
  totalCount: number;
  openCount: number;
  nextItems: DesktopMenuBarTodayItem[];
}

export interface DesktopMenuBarFocus {
  id: string;
  label: string;
  startedAt: string;
  plannedMinutes: number | null;
  status?: "running" | "paused";
  pausedAt?: string | null;
  pausedMs?: number;
  checkedInAt?: string | null;
}

export interface DesktopGoPlace {
  id: string;
  name: string;
  path: string;
  search?: Record<string, string>;
  /** Single key after G, e.g. "T", "I", "1". */
  key?: string;
  section: "pages" | "spaces" | "bottom";
}

export interface DesktopMenuBarTarget {
  path: string;
  search?: Record<string, string>;
}

/** Everything the Mac menu bar, Dock menu, and top Go menu show from the live workspace. */
export interface DesktopMenuBarState {
  waitingCount: number;
  waitingItems: DesktopMenuBarWaitingItem[];
  /** Destination for the tray menu's "and N more…" waiting overflow entry when Today is off. */
  waitingOverflowTarget?: DesktopMenuBarTarget;
  todayEnabled: boolean;
  today: DesktopMenuBarToday | null;
  focus: DesktopMenuBarFocus | null;
  places: DesktopGoPlace[];
}

/** B for B4Work. Neither macOS nor common apps use these keys for something else. */
export const USUAL_ADD_KEYS = "Control+Command+B";

export function isMenuBarBadgeMode(value: unknown): value is MenuBarBadgeMode {
  return value === "waiting" || value === "today" || value === "none";
}

export interface MenuBarFocusDisplay {
  /** Compact text shown beside the menu bar icon ("24 min", "0:45", "Paused", "Done", or "14 min"). */
  trayTitle: string;
  /** Status portion shown inside the menu ("24 min left", "Paused (14 min left)", "14 min so far", "Time is up"). */
  menuLeft: string;
  /** Milliseconds until the displayed text next changes, or null when frozen/finished. */
  nextTickMs: number | null;
  isPaused: boolean;
  isOpenEnded: boolean;
  isDone: boolean;
  isOvertime: boolean;
  canExtend: boolean;
  remainingSec: number | null;
  elapsedSec: number;
}

function formatCompactSeconds(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) return `0:${String(safe).padStart(2, "0")}`;
  return `${Math.ceil(safe / 60)} min`;
}

/**
 * Formats an active focus session calmly for the Mac menu bar:
 * - Timed running: minutes ("24 min"), seconds only during the final minute ("0:45"), and "Done" once time is up (reporting overtime in the menu).
 * - Open-ended running ("Until I stop"): elapsed minutes ("<1 min", "14 min") without ticking every second, or "Still there?" when a 3-hour check-in is due.
 * - Paused: frozen "Paused" in the bar with the paused remaining/elapsed time in the menu.
 */
export function formatMenuBarFocusDisplay(focus: FocusTiming, nowMs: number): MenuBarFocusDisplay {
  const state = computeFocusState(focus, nowMs);
  const {
    isPaused,
    isOpenEnded,
    isDone,
    isOvertime,
    canExtend,
    remainingSec,
    elapsedSec,
    elapsedMinutes,
    needsCheckIn,
    msUntilCheckIn,
  } = state;

  if (isPaused) {
    let menuLeft: string;
    if (isOpenEnded) {
      const elapsedMins = Math.floor(elapsedSec / 60);
      const soFar = elapsedMins === 0 ? "<1 min" : `${elapsedMins} min`;
      menuLeft = `Paused · ${soFar} so far`;
    } else if (isDone) {
      menuLeft = "Paused · Time is up";
    } else {
      menuLeft = `Paused · ${formatCompactSeconds(remainingSec ?? 0)} left`;
    }
    return {
      trayTitle: "Paused",
      menuLeft,
      nextTickMs: null,
      isPaused: true,
      isOpenEnded,
      isDone,
      isOvertime,
      canExtend,
      remainingSec,
      elapsedSec,
    };
  }

  if (isOpenEnded) {
    const elapsedMins = Math.floor(elapsedSec / 60);
    const compact = elapsedMins === 0 ? "<1 min" : `${elapsedMins} min`;
    const secUntilNextMinute = 60 - (elapsedSec % 60);
    const minuteTickMs = secUntilNextMinute * 1_000;
    const nextTickMs =
      msUntilCheckIn !== null && msUntilCheckIn > 0
        ? Math.min(minuteTickMs, msUntilCheckIn)
        : minuteTickMs;
    return {
      trayTitle: needsCheckIn ? "Still there?" : compact,
      menuLeft: needsCheckIn ? `${compact} · Still focusing?` : `${compact} so far`,
      nextTickMs,
      isPaused: false,
      isOpenEnded: true,
      isDone: false,
      isOvertime: false,
      canExtend: false,
      remainingSec: null,
      elapsedSec,
    };
  }

  const leftSec = remainingSec ?? 0;
  if (leftSec === 0) {
    const secUntilNextMinute = 60 - (elapsedSec % 60);
    return {
      trayTitle: "Done",
      menuLeft: isOvertime ? `Time is up (${elapsedMinutes} min elapsed)` : "Time is up",
      nextTickMs: canExtend ? secUntilNextMinute * 1_000 : null,
      isPaused: false,
      isOpenEnded: false,
      isDone: true,
      isOvertime,
      canExtend,
      remainingSec: 0,
      elapsedSec,
    };
  }

  if (leftSec < 60) {
    const formatted = `0:${String(leftSec).padStart(2, "0")}`;
    return {
      trayTitle: formatted,
      menuLeft: `${formatted} left`,
      nextTickMs: 1_000,
      isPaused: false,
      isOpenEnded: false,
      isDone: false,
      isOvertime: false,
      canExtend,
      remainingSec: leftSec,
      elapsedSec,
    };
  }

  const mins = Math.ceil(leftSec / 60);
  // At 60s ("1 min"), tick in 1s to enter the final-minute countdown ("0:59").
  // Above 60s, wake up right when the rounded-up minute drops by 1.
  const secUntilChange = leftSec === 60 ? 1 : ((leftSec - 1) % 60) + 1;
  return {
    trayTitle: `${mins} min`,
    menuLeft: `${mins} min left`,
    nextTickMs: secUntilChange * 1_000,
    isPaused: false,
    isOpenEnded: false,
    isDone: false,
    isOvertime: false,
    canExtend,
    remainingSec: leftSec,
    elapsedSec,
  };
}

export { isFocusSessionPaused };

/** Text shown beside the menu bar icon (running focus timer takes priority over the count). */
export function formatMenuBarTrayTitle(
  state: Pick<DesktopMenuBarState, "waitingCount" | "today" | "focus">,
  badgeMode: MenuBarBadgeMode,
  nowMs: number,
): string {
  if (state.focus) {
    return formatMenuBarFocusDisplay(state.focus, nowMs).trayTitle;
  }
  if (badgeMode === "none") return "";
  if (badgeMode === "today") {
    const left = state.today?.openCount ?? 0;
    return left > 0 ? String(left) : "";
  }
  return state.waitingCount > 0 ? String(state.waitingCount) : "";
}

export type B4WorkUrlAction =
  | { kind: "add"; draft: DesktopCaptureDraft }
  | { kind: "item"; itemId: string }
  | { kind: "navigate"; path: string }
  | { kind: "open" };

const SAFE_ITEM_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_URL_CAPTURE_TEXT_LEN = 1000;
const MAX_URL_CAPTURE_NOTES_LEN = 10_000;

const ALLOWED_SCHEME_ROUTES: Readonly<Record<string, string>> = {
  today: "/today",
  intake: "/intake",
  calendar: "/calendar",
  pages: "/pages",
  habits: "/habits",
  agents: "/agents",
  metrics: "/metrics",
  views: "/views",
  review: "/review",
  settings: "/settings",
  history: "/activity",
  activity: "/activity",
  help: "/help",
};

/**
 * Parses an incoming `b4work://` deep link cleanly and fail-closed.
 * Supported forms:
 * - `b4work://add?text=…&url=…&notes=…` (also accepts `capture=…` as an alias for `text`)
 * - `b4work://item/<id>` (and `b4work://items/<id>`)
 * - `b4work://today` (and other core routes) / `b4work://open`
 * External URLs in `url=` are strictly validated to `http:` / `https:` with click tracking removed.
 */
export function parseB4WorkUrl(rawUrl: string): B4WorkUrlAction | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!/^b4work:/i.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "b4work:") return null;

  const host = parsed.hostname.toLowerCase();
  const pathSegments = parsed.pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });

  if (!host && pathSegments.length === 0) {
    return { kind: "open" };
  }

  const head = host || (pathSegments[0]?.toLowerCase() ?? "");
  const rest = host ? pathSegments : pathSegments.slice(1);

  if (head === "open") {
    return { kind: "open" };
  }

  if (head === "add") {
    const rawText = parsed.searchParams.get("text") ?? parsed.searchParams.get("capture") ?? "";
    const text = cleanLine(rawText).trim().slice(0, MAX_URL_CAPTURE_TEXT_LEN);

    const rawLink = parsed.searchParams.get("url");
    let url: string | undefined;
    if (rawLink) {
      const checked = validateItemLinkUrl(stripTrackingParams(rawLink));
      if (checked.ok) url = checked.url;
    }

    const rawNotes = parsed.searchParams.get("notes");
    const notes = rawNotes
      ? cleanText(rawNotes).trim().slice(0, MAX_URL_CAPTURE_NOTES_LEN) || undefined
      : undefined;

    return {
      kind: "add",
      draft: {
        text,
        ...(url ? { url } : {}),
        ...(notes ? { notes } : {}),
      },
    };
  }

  if (head === "item" || head === "items") {
    // Reject raw path-traversal segments before WHATWG URL normalization collapses `/../`
    const rawBeforeQuery = trimmed.split(/[?#]/, 1)[0] ?? "";
    if (
      /(?:^|[\\/])\.\.(?:[\\/]|$)|%2e%2e/i.test(rawBeforeQuery) ||
      rawBeforeQuery.includes("\\")
    ) {
      return null;
    }
    if (rest.length > 1) return null;
    const id = (rest[0] ?? parsed.searchParams.get("id") ?? "").trim();
    if (!id || !SAFE_ITEM_ID_RE.test(id)) return null;
    return { kind: "item", itemId: id };
  }

  const route = ALLOWED_SCHEME_ROUTES[head];
  if (route) {
    return { kind: "navigate", path: route };
  }

  return null;
}

export interface DesktopApp {
  /** Brings the window of this page to the front, also after someone closed it. */
  showWindow(): Promise<void>;
  /** Says in the menu bar how much waits for the user. */
  showCount(count: number): Promise<void>;
  /** Updates the Mac menu bar, Dock menu, and top Go menu with live workspace state. */
  updateMenuBar(state: DesktopMenuBarState): Promise<void>;
  /** Gives menus and windows of the system the same colors as the page. */
  setTheme(theme: "system" | "light" | "dark"): Promise<void>;
  /** Starts B4Work when it isn't running any more. */
  start(): Promise<void>;
  /** Renews the desktop app's browser session cookie from the local daemon token. */
  renewSession(): Promise<boolean>;
  readSettings(): Promise<DesktopSettings>;
  changeSettings(change: DesktopSettingsChange): Promise<DesktopSettings>;
  /** Puts the small window for a new item away. */
  closeAddWindow(): Promise<void>;
  /** Opens an item in the usual window, from the small one. */
  openItem(itemId: string): Promise<void>;
  /** Finds text on the open page in this window. `isNew` starts a new search; false steps to the next match. */
  findInPage(text: string, options?: { forward?: boolean; isNew?: boolean }): Promise<void>;
  /** Clears find-in-page highlights in this window. */
  stopFindInPage(): Promise<void>;
  /** Opens a folder dialog on this window, returning the chosen path or null when canceled. */
  pickFolder(mode?: "copy" | "browse"): Promise<string | null>;
  /** Listens to what the app asks for. Returns how to stop. */
  onCommand(listener: (command: DesktopCommand) => void): () => void;
  /** Listens to match counts from `findInPage`. Returns how to stop. */
  onFindResult(listener: (result: DesktopFindResult) => void): () => void;
}
