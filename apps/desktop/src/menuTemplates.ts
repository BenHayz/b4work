import {
  type DesktopGoPlace,
  type DesktopMenuBarState,
  formatMenuBarFocusDisplay,
  isFocusSessionPaused,
} from "@b4work/contracts/desktop";
import { cleanLine } from "@b4work/contracts/text";
import type { MenuItemConstructorOptions } from "electron";

export const EMPTY_MENU_BAR_STATE: DesktopMenuBarState = {
  waitingCount: 0,
  waitingItems: [],
  todayEnabled: false,
  today: null,
  focus: null,
  places: [],
};

const MAX_WAITING_LINES = 5;
const MAX_TODAY_LINES = 3;

export function truncateMenuLabel(raw: string, maxLen: number): string {
  const clean = cleanLine(raw).replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/** Escapes `&` so Electron does not interpret single ampersands as menu mnemonics. */
export function escapeMenuLabel(label: string): string {
  return label.replaceAll("&", "&&");
}

export interface GoMenuCallbacks {
  onNavigate: (target: { path: string; search?: Record<string, string> }) => void;
}

/**
 * Builds the macOS top-bar `Go` menu from enabled workspace pages, Spaces, and History,
 * displaying two-key chord shortcuts (`G then T`, `G then I`, `G then 1`) as calm inline text.
 */
export function buildGoMenuItems(
  places: readonly DesktopGoPlace[],
  callbacks: GoMenuCallbacks,
): MenuItemConstructorOptions[] {
  const pages = places.filter((place) => place.section === "pages");
  const spaces = places.filter((place) => place.section === "spaces");
  const bottom = places.filter((place) => place.section === "bottom");

  const toItem = (place: DesktopGoPlace): MenuItemConstructorOptions => ({
    label: escapeMenuLabel(place.key ? `${place.name} · G then ${place.key}` : place.name),
    click: () => callbacks.onNavigate({ path: place.path, search: place.search }),
  });

  const groups = [pages, spaces, bottom].filter((group) => group.length > 0);
  if (groups.length === 0) {
    return [{ label: "Loading…", enabled: false }];
  }

  const items: MenuItemConstructorOptions[] = [];
  for (let i = 0; i < groups.length; i += 1) {
    if (i > 0) items.push({ type: "separator" });
    for (const place of groups[i] ?? []) {
      items.push(toItem(place));
    }
  }
  return items;
}

export interface HelpMenuCallbacks {
  onOpenGuide: () => void;
  onOpenShortcuts: () => void;
  onOpenWhatsNew: () => void;
  onOpenTroubleshooting: () => void;
}

export function buildHelpMenuItems(callbacks: HelpMenuCallbacks): MenuItemConstructorOptions[] {
  return [
    { label: "B4Work Guide", click: callbacks.onOpenGuide },
    { label: "Keyboard Shortcuts", click: callbacks.onOpenShortcuts },
    { type: "separator" },
    { label: "What's New", click: callbacks.onOpenWhatsNew },
    { label: "Report a Problem…", click: callbacks.onOpenTroubleshooting },
  ];
}

export interface TrayMenuCallbacks {
  addKeys: string | null;
  nowMs?: number;
  onOpenMain: () => void;
  onToggleAdd: () => void;
  onOpenItem: (itemId: string) => void;
  onOpenApproval: (path: string, search?: Record<string, string>) => void;
  onOpenToday: () => void;
  onOpenFocus: () => void;
  onPauseFocus: () => void;
  onResumeFocus: () => void;
  onExtendFocus5: () => void;
  onStopFocus: () => void;
  onOpenSettings: () => void;
}

/** Builds the live menu bar tray menu: active focus timer, waiting items, today's plan, and core actions. */
export function buildTrayMenuItems(
  state: DesktopMenuBarState,
  callbacks: TrayMenuCallbacks,
): MenuItemConstructorOptions[] {
  const nowMs = callbacks.nowMs ?? Date.now();
  const items: MenuItemConstructorOptions[] = [];

  if (state.focus) {
    const focusDisplay = formatMenuBarFocusDisplay(state.focus, nowMs);
    const label = escapeMenuLabel(truncateMenuLabel(state.focus.label || "Focus session", 42));
    items.push(
      { label: `${label} · ${focusDisplay.menuLeft}`, click: callbacks.onOpenFocus },
      focusDisplay.isPaused
        ? { label: "Resume", click: callbacks.onResumeFocus }
        : { label: "Pause", click: callbacks.onPauseFocus },
    );
    if (!focusDisplay.isOpenEnded) {
      items.push({
        label: "+5 minutes",
        enabled: focusDisplay.canExtend,
        click: callbacks.onExtendFocus5,
      });
    }
    items.push({ label: "Stop", click: callbacks.onStopFocus }, { type: "separator" });
  }

  const waiting = state.waitingItems.slice(0, MAX_WAITING_LINES);
  if (waiting.length > 0) {
    for (const entry of waiting) {
      items.push({
        label: escapeMenuLabel(truncateMenuLabel(entry.label, 64)),
        click: () => {
          if (entry.kind === "proposal") {
            callbacks.onOpenApproval(entry.path ?? "/agents", entry.search);
          } else {
            callbacks.onOpenItem(entry.id);
          }
        },
      });
    }
    const remainingWaiting = Math.max(0, state.waitingCount - waiting.length);
    if (remainingWaiting > 0) {
      const hasGlobalAgents = state.places.some((place) => place.path === "/agents");
      const firstProposalWithRoute = state.waitingItems.find(
        (entry) => entry.kind === "proposal" && entry.path,
      );
      const overflowTarget = state.waitingOverflowTarget
        ? state.waitingOverflowTarget
        : state.todayEnabled
          ? { path: "/today" }
          : hasGlobalAgents
            ? { path: "/agents" }
            : firstProposalWithRoute?.path
              ? { path: firstProposalWithRoute.path, search: firstProposalWithRoute.search }
              : null;
      items.push({
        label: `and ${remainingWaiting} more…`,
        click: () => {
          if (!overflowTarget) {
            callbacks.onOpenMain();
            return;
          }
          if (overflowTarget.path === "/today" && !overflowTarget.search) {
            callbacks.onOpenToday();
          } else {
            callbacks.onOpenApproval(overflowTarget.path, overflowTarget.search);
          }
        },
      });
    }
    items.push({ type: "separator" });
  }

  if (state.todayEnabled && state.today) {
    const { doneCount, totalCount, nextItems } = state.today;
    if (totalCount > 0) {
      items.push({
        label: `${doneCount} of ${totalCount} done`,
        click: callbacks.onOpenToday,
      });
      for (const nextItem of nextItems.slice(0, MAX_TODAY_LINES)) {
        items.push({
          label: escapeMenuLabel(truncateMenuLabel(nextItem.title, 60)),
          click: () => callbacks.onOpenItem(nextItem.id),
        });
      }
    } else {
      items.push({ label: "Nothing planned for today", enabled: false });
    }
    items.push({ type: "separator" });
  }

  items.push(
    { label: "Open B4Work", click: callbacks.onOpenMain },
    {
      label: "Add an Item…",
      accelerator: callbacks.addKeys ?? undefined,
      registerAccelerator: false,
      click: callbacks.onToggleAdd,
    },
    { type: "separator" },
    { label: "Settings…", click: callbacks.onOpenSettings },
    { type: "separator" },
    { label: "Quit B4Work", role: "quit" },
  );

  return items;
}

export interface DockMenuCallbacks {
  addKeys: string | null;
  onToggleAdd: () => void;
  onOpenToday: () => void;
  onStartFocus: () => void;
  onPauseFocus: () => void;
  onResumeFocus: () => void;
  onStopFocus: () => void;
}

/**
 * Builds the macOS Dock icon menu. "Add an Item…" stays first (index 0), followed by Today and
 * focus controls whenever the Today module is enabled.
 */
export function buildDockMenuItems(
  state: DesktopMenuBarState,
  callbacks: DockMenuCallbacks,
): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [
    {
      label: "Add an Item…",
      accelerator: callbacks.addKeys ?? undefined,
      registerAccelerator: false,
      click: callbacks.onToggleAdd,
    },
  ];
  if (state.todayEnabled) {
    items.push({ label: "Today", click: callbacks.onOpenToday });
    if (state.focus) {
      items.push(
        isFocusSessionPaused(state.focus)
          ? { label: "Resume Focus", click: callbacks.onResumeFocus }
          : { label: "Pause Focus", click: callbacks.onPauseFocus },
        { label: "Stop Focus", click: callbacks.onStopFocus },
      );
    } else {
      items.push({ label: "Start Focus", click: callbacks.onStartFocus });
    }
  }
  return items;
}
