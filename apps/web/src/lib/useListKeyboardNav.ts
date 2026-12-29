import type { Item, ItemPriority } from "@b4work/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  getOpenItemId,
  isItemPanelOpen,
  registerActiveList,
  unregisterActiveList,
  useOpenItemPanel,
} from "./itemPanel.ts";
import {
  acquireShortcutFieldGuard,
  getFieldTypingEpoch,
  isChordEventConsumed,
  isFieldGoneSuppressed,
  isFindBarOpen,
  isGChordActive,
  isModalOrDialogOpen,
  isTextEditableElement,
} from "./shortcutState.ts";
import { plainShortcutKey } from "./shortcuts.ts";

export interface UseListKeyboardNavOptions {
  items: readonly Item[];
  enabled?: boolean;
  onOpen: (item: Item) => void;
  onToggleDone?: (item: Item) => void;
  onScheduleToday?: (item: Item) => void;
  onScheduleTomorrow?: (item: Item) => void;
  onParkLater?: (item: Item) => void;
  onArchive?: (item: Item) => void;
  onSetPriority?: (item: Item, priority: ItemPriority) => void;
  onStartFocus?: (item: Item) => void;
  onCopyPrompt?: (item: Item) => void;
  onCycleDaySlot?: (item: Item) => void;
  onToggleSelect?: (item: Item, shiftKey: boolean) => void;
}

export const PRIORITY_KEY_MAP: Record<string, ItemPriority> = {
  "1": "urgent",
  "2": "high",
  "3": "medium",
  "4": "low",
  "0": "none",
};

const UNSAFE_ATTR_SELECTOR_RE = /["\\\n\r\f]/;

function findRowElement(id: string): HTMLElement | null {
  if (!UNSAFE_ATTR_SELECTOR_RE.test(id)) {
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(id) : id;
    try {
      return document.querySelector<HTMLElement>(`[data-kb-item-id="${escaped}"]`);
    } catch {
      // Fall through to attribute scan if the DOM engine rejects the selector.
    }
  }
  for (const el of document.querySelectorAll<HTMLElement>("[data-kb-item-id]")) {
    if (el.getAttribute("data-kb-item-id") === id) return el;
  }
  return null;
}

/** Whether the row is currently visible on screen (so list shortcuts never mutate off-screen rows). */
function isRowVisibleOnScreen(id: string): boolean {
  const row = findRowElement(id);
  if (!row) {
    // Synthetic hook-only tests may mount useListKeyboardNav without rendering [data-kb-item-id] rows.
    return document.querySelector("[data-kb-item-id]") === null;
  }
  const rect = row.getBoundingClientRect();
  // Unmeasured DOM environments (happy-dom) report an all-zero DOMRect.
  if (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.left === 0) {
    return true;
  }
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  if (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) {
    return false;
  }
  const scrollParent = row.closest<HTMLElement>("main");
  if (scrollParent) {
    const parentRect = scrollParent.getBoundingClientRect();
    if (parentRect.width > 0 || parentRect.height > 0) {
      if (rect.bottom <= parentRect.top || rect.top >= parentRect.bottom) {
        return false;
      }
    }
  }
  return true;
}

function scrollRowIntoView(id: string): void {
  const el = findRowElement(id);
  if (el && typeof el.scrollIntoView === "function") {
    el.scrollIntoView({ block: "nearest" });
  }
}

function focusRow(id: string): void {
  const row = findRowElement(id);
  if (!row) return;
  const trigger = row.querySelector<HTMLElement>("[data-kb-item-trigger]");
  const target = trigger ?? row.querySelector<HTMLElement>("button, a[href]");
  if (target && document.activeElement !== target) {
    target.focus({ preventScroll: true });
  }
}

function itemIdOfNode(node: EventTarget | null): string | null {
  const el = node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
  return el?.closest<HTMLElement>("[data-kb-item-id]")?.getAttribute("data-kb-item-id") ?? null;
}

function isFocusedRowTrigger(itemId: string): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  if (!active.hasAttribute("data-kb-item-trigger")) return false;
  return itemIdOfNode(active) === itemId;
}

function isInteractiveButtonOrLinkFocused(): boolean {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName.toLowerCase();
  return tag === "button" || tag === "a" || tag === "summary";
}

function isInteractiveControlFocused(target: EventTarget | null): boolean {
  const check = (node: EventTarget | null): boolean => {
    if (!(node instanceof HTMLElement)) return false;
    const tag = node.tagName.toLowerCase();
    if (
      tag === "button" ||
      tag === "a" ||
      tag === "summary" ||
      tag === "input" ||
      tag === "textarea" ||
      tag === "select"
    ) {
      return true;
    }
    if (node.isContentEditable) return true;
    return Boolean(
      node.closest(
        'button, a, summary, [role="checkbox"], [role="button"], [role="menuitem"], [role="option"], [contenteditable]:not([contenteditable="false"])',
      ),
    );
  };
  return check(target) || check(document.activeElement);
}

function runItemActionKey(
  key: string,
  e: KeyboardEvent,
  item: Item,
  opts: UseListKeyboardNavOptions,
  hooks?: { onBeforeRemoveAction?: () => void; onOtherAction?: () => void },
): boolean {
  if (key === "x" && opts.onToggleDone) {
    e.preventDefault();
    hooks?.onBeforeRemoveAction?.();
    opts.onToggleDone(item);
    return true;
  }

  if (key === "t" && opts.onScheduleToday) {
    e.preventDefault();
    hooks?.onOtherAction?.();
    opts.onScheduleToday(item);
    return true;
  }

  if (key === "m" && opts.onScheduleTomorrow) {
    e.preventDefault();
    hooks?.onOtherAction?.();
    opts.onScheduleTomorrow(item);
    return true;
  }

  if (key === "l" && opts.onParkLater) {
    e.preventDefault();
    hooks?.onOtherAction?.();
    opts.onParkLater(item);
    return true;
  }

  if (key === "e" && opts.onArchive) {
    e.preventDefault();
    hooks?.onBeforeRemoveAction?.();
    opts.onArchive(item);
    return true;
  }

  if (key === "f" && opts.onStartFocus && !item.completedAt) {
    e.preventDefault();
    hooks?.onOtherAction?.();
    opts.onStartFocus(item);
    return true;
  }

  if (key === "y" && opts.onCopyPrompt) {
    e.preventDefault();
    hooks?.onOtherAction?.();
    opts.onCopyPrompt(item);
    return true;
  }

  if (key === "d" && opts.onCycleDaySlot && !item.completedAt) {
    e.preventDefault();
    hooks?.onOtherAction?.();
    opts.onCycleDaySlot(item);
    return true;
  }

  const prio = PRIORITY_KEY_MAP[key];
  if (prio && opts.onSetPriority) {
    e.preventDefault();
    hooks?.onOtherAction?.();
    opts.onSetPriority(item, prio);
    return true;
  }

  return false;
}

/**
 * Linear-speed keyboard triage hook for item lists (Intake, Today, Space List/Table, Views, Cycles).
 * Keeps the list frame synced with clicks, Tab focus, and the open item panel, lets list shortcuts
 * act on the open item (and step through the list with J/K or after X/E), and coordinates with
 * `g + <key>` chords, dialogs, menus, and text fields.
 */
export function useListKeyboardNav(options: UseListKeyboardNavOptions) {
  const { items, enabled = true } = options;
  const openPanel = useOpenItemPanel();
  const openItemId = openPanel?.itemId ?? null;
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const lastIndexRef = useRef<number>(-1);
  const listIdRef = useRef<symbol | null>(null);
  if (!listIdRef.current) listIdRef.current = Symbol("listKeyboardNav");
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const openPanelRef = useRef(openPanel);
  openPanelRef.current = openPanel;

  /** Tracks an X/E shortcut pressed while an item in this list was open, so removing it opens the next one. */
  const pendingAdvanceRef = useRef<{ itemId: string; index: number } | null>(null);
  /** Tracks a pending async navigation to the next/previous item triggered by J/K or X/E auto-advance. */
  const advancingToRef = useRef<string | null>(null);
  /** Tracks which item from this list was open before the panel closed, to keep focus on it. */
  const prevOpenInListRef = useRef<string | null>(null);
  /** Tracks the last open item scrolled into view by this list. */
  const lastScrolledOpenIdRef = useRef<string | null>(null);
  /** Field typing epoch confirmed by moving the list cursor (J/K/Arrows, click, or Tab). */
  const confirmedEpochRef = useRef<number>(getFieldTypingEpoch());
  /** Timestamp of the latest Tab keydown so Tab focusin confirms the cursor, unlike modal focus return. */
  const lastTabKeyMsRef = useRef<number>(0);

  const openIdx = openItemId ? items.findIndex((it) => it.id === openItemId) : -1;

  // Register this list's active items so `OpenItem` knows when a list handles shortcuts for it.
  useLayoutEffect(() => {
    const id = listIdRef.current as symbol;
    if (!enabled) {
      unregisterActiveList(id);
      return;
    }
    registerActiveList(id, new Set(items.map((item) => item.id)));
    return () => unregisterActiveList(id);
  }, [enabled, items]);

  // Synchronize focusedId with the open item panel, auto-advance after X/E removal, and keep
  // focus on the previously open item when the panel closes.
  useEffect(() => {
    if (!enabled) return;

    if (openPanel && openItemId) {
      if (advancingToRef.current === openItemId) {
        advancingToRef.current = null;
      }

      if (openIdx !== -1) {
        prevOpenInListRef.current = openItemId;
        lastIndexRef.current = openIdx;
        if (focusedId !== openItemId) setFocusedId(openItemId);
        if (lastScrolledOpenIdRef.current !== openItemId) {
          lastScrolledOpenIdRef.current = openItemId;
          scrollRowIntoView(openItemId);
        }
        if (pendingAdvanceRef.current && pendingAdvanceRef.current.itemId !== openItemId) {
          pendingAdvanceRef.current = null;
        }
        return;
      }

      // Open item is not currently in `items`.
      lastScrolledOpenIdRef.current = null;

      // If we just navigated to another item in this list and the route hasn't committed yet, wait.
      if (advancingToRef.current && items.some((it) => it.id === advancingToRef.current)) {
        return;
      }
      advancingToRef.current = null;

      const pending = pendingAdvanceRef.current;
      if (pending && pending.itemId === openItemId) {
        pendingAdvanceRef.current = null;
        if (items.length === 0) {
          prevOpenInListRef.current = null;
          lastIndexRef.current = -1;
          setFocusedId(null);
          openPanel.onClose();
          return;
        }
        const nextIdx = Math.min(Math.max(0, pending.index), items.length - 1);
        const nextItem = items[nextIdx];
        if (nextItem) {
          lastIndexRef.current = nextIdx;
          advancingToRef.current = nextItem.id;
          prevOpenInListRef.current = nextItem.id;
          lastScrolledOpenIdRef.current = nextItem.id;
          setFocusedId(nextItem.id);
          scrollRowIntoView(nextItem.id);
          optionsRef.current.onOpen(nextItem);
        }
        return;
      }

      // An unrelated item (or one removed outside X/E) is open: don't highlight a stale row behind it.
      if (items.length > 0 && focusedId !== null) {
        setFocusedId(null);
        lastIndexRef.current = -1;
      }
      if (prevOpenInListRef.current === openItemId && items.length > 0) {
        prevOpenInListRef.current = null;
      }
      return;
    }

    // No registered item panel is open.
    lastScrolledOpenIdRef.current = null;
    pendingAdvanceRef.current = null;
    advancingToRef.current = null;

    if (prevOpenInListRef.current) {
      const closedId = prevOpenInListRef.current;
      prevOpenInListRef.current = null;
      const closedIdx = items.findIndex((it) => it.id === closedId);
      if (closedIdx !== -1) {
        lastIndexRef.current = closedIdx;
        if (focusedId !== closedId) setFocusedId(closedId);
        const active = document.activeElement;
        if (
          !isModalOrDialogOpen() &&
          !isFindBarOpen() &&
          (active === null || active === document.body || itemIdOfNode(active) !== null)
        ) {
          focusRow(closedId);
        }
        return;
      }
    }

    // Keep cursor gracefully positioned when the focused item is triaged/removed while panel is closed.
    if (!focusedId) return;
    const idx = items.findIndex((it) => it.id === focusedId);
    if (idx !== -1) {
      lastIndexRef.current = idx;
      return;
    }
    if (items.length === 0) {
      setFocusedId(null);
      lastIndexRef.current = -1;
      return;
    }
    const nextIdx = Math.min(Math.max(0, lastIndexRef.current), items.length - 1);
    const nextItem = items[nextIdx];
    setFocusedId(nextItem ? nextItem.id : null);
    lastIndexRef.current = nextItem ? nextIdx : -1;
    if (
      nextItem &&
      !isItemPanelOpen() &&
      !isModalOrDialogOpen() &&
      !isFindBarOpen() &&
      (document.activeElement === null || document.activeElement === document.body)
    ) {
      focusRow(nextItem.id);
    }
  }, [enabled, items, focusedId, openPanel, openItemId, openIdx]);

  const effectiveFocusedId =
    openPanel !== null
      ? openIdx !== -1
        ? openItemId
        : advancingToRef.current && items.some((it) => it.id === advancingToRef.current)
          ? advancingToRef.current
          : null
      : focusedId;

  const focusedIdRef = useRef<string | null>(effectiveFocusedId);
  focusedIdRef.current = effectiveFocusedId;

  // Keep focusedId synced with row clicks and Tab/DOM focus.
  useEffect(() => {
    if (!enabled) return;

    const trackTabKey = (event: KeyboardEvent) => {
      if (event.key === "Tab") lastTabKeyMsRef.current = Date.now();
    };

    const syncFromRowEvent = (event: Event) => {
      if (event.type === "pointerdown" || event.type === "click") {
        pendingAdvanceRef.current = null;
      }
      const list = optionsRef.current.items;
      const currentOpenId = openPanelRef.current?.itemId ?? getOpenItemId();
      if (currentOpenId && list.some((it) => it.id === currentOpenId)) return;

      const id = itemIdOfNode(event.target);
      if (!id) return;
      const idx = list.findIndex((it) => it.id === id);
      if (idx === -1) return;
      lastIndexRef.current = idx;
      if (
        event.type === "pointerdown" ||
        event.type === "click" ||
        (event.type === "focusin" && Date.now() - lastTabKeyMsRef.current < 100)
      ) {
        confirmedEpochRef.current = getFieldTypingEpoch();
      }
      if (focusedIdRef.current !== id) {
        focusedIdRef.current = id;
        setFocusedId(id);
      }
    };

    document.addEventListener("keydown", trackTabKey, true);
    document.addEventListener("focusin", syncFromRowEvent, true);
    document.addEventListener("pointerdown", syncFromRowEvent, true);
    document.addEventListener("click", syncFromRowEvent, true);
    return () => {
      document.removeEventListener("keydown", trackTabKey, true);
      document.removeEventListener("focusin", syncFromRowEvent, true);
      document.removeEventListener("pointerdown", syncFromRowEvent, true);
      document.removeEventListener("click", syncFromRowEvent, true);
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const releaseGuard = acquireShortcutFieldGuard();
    let suppressSpaceKeyUp = false;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const key = plainShortcutKey(e);
      if (!key) return;
      if (isChordEventConsumed(e) || isGChordActive() || isFieldGoneSuppressed(e)) return;
      if (isTextEditableElement(e.target) || isModalOrDialogOpen() || isFindBarOpen()) return;

      const opts = optionsRef.current;
      const list = opts.items;
      if (list.length === 0) return;

      if (isItemPanelOpen()) {
        const currentOpenId =
          advancingToRef.current ?? openPanelRef.current?.itemId ?? getOpenItemId();
        const currentOpenIdx = currentOpenId ? list.findIndex((it) => it.id === currentOpenId) : -1;
        if (currentOpenIdx === -1) return;

        if (key === "j" || key === "k") {
          e.preventDefault();
          confirmedEpochRef.current = getFieldTypingEpoch();
          pendingAdvanceRef.current = null;
          const nextIdx =
            key === "j"
              ? Math.min(list.length - 1, currentOpenIdx + 1)
              : Math.max(0, currentOpenIdx - 1);
          const target = list[nextIdx];
          if (target) {
            lastIndexRef.current = nextIdx;
            focusedIdRef.current = target.id;
            lastScrolledOpenIdRef.current = target.id;
            setFocusedId(target.id);
            scrollRowIntoView(target.id);
            if (itemIdOfNode(document.activeElement) !== null) focusRow(target.id);
            if (target.id !== currentOpenId) {
              advancingToRef.current = target.id;
              opts.onOpen(target);
            }
          }
          return;
        }

        // Ignore key auto-repeat for ALL mutating shortcuts so holding E/X changes only one item.
        if (e.repeat) return;

        const target = list[currentOpenIdx];
        if (!target) return;

        runItemActionKey(key, e, target, opts, {
          onBeforeRemoveAction: () => {
            pendingAdvanceRef.current = { itemId: target.id, index: currentOpenIdx };
          },
          onOtherAction: () => {
            pendingAdvanceRef.current = null;
          },
        });
        return;
      }

      const curId = focusedIdRef.current;
      const curIdx = curId ? list.findIndex((it) => it.id === curId) : -1;

      if (key === "j" || key === "ArrowDown") {
        e.preventDefault();
        confirmedEpochRef.current = getFieldTypingEpoch();
        let nextIdx: number;
        if (curIdx !== -1) {
          nextIdx = Math.min(list.length - 1, curIdx + 1);
        } else {
          const domId = itemIdOfNode(document.activeElement);
          const domIdx = domId ? list.findIndex((it) => it.id === domId) : -1;
          nextIdx = domIdx !== -1 ? domIdx : 0;
        }
        const target = list[nextIdx];
        if (target) {
          lastIndexRef.current = nextIdx;
          focusedIdRef.current = target.id;
          setFocusedId(target.id);
          scrollRowIntoView(target.id);
          focusRow(target.id);
        }
        return;
      }

      if (key === "k" || key === "ArrowUp") {
        e.preventDefault();
        confirmedEpochRef.current = getFieldTypingEpoch();
        let nextIdx: number;
        if (curIdx !== -1) {
          nextIdx = Math.max(0, curIdx - 1);
        } else {
          const domId = itemIdOfNode(document.activeElement);
          const domIdx = domId ? list.findIndex((it) => it.id === domId) : -1;
          nextIdx = domIdx !== -1 ? domIdx : list.length - 1;
        }
        const target = list[nextIdx];
        if (target) {
          lastIndexRef.current = nextIdx;
          focusedIdRef.current = target.id;
          setFocusedId(target.id);
          scrollRowIntoView(target.id);
          focusRow(target.id);
        }
        return;
      }

      // Ignore key auto-repeat for ALL mutating/action shortcuts so holding `e`/`x`/`t` can NEVER
      // accidentally archive or bulk-mutate an entire list!
      if (e.repeat) {
        if (key === " " && opts.onToggleSelect && curId !== null && isFocusedRowTrigger(curId)) {
          e.preventDefault();
        }
        return;
      }

      if (key === "Escape" && curId !== null) {
        e.preventDefault();
        focusedIdRef.current = null;
        setFocusedId(null);
        lastIndexRef.current = -1;
        return;
      }

      const focused = curIdx !== -1 ? list[curIdx] : null;
      if (!focused) return;

      // After typing in any field, the list cursor must move once (J/K/Arrows, click, or Tab)
      // and the focused row must show on screen before triage shortcuts can act on it.
      if (getFieldTypingEpoch() > confirmedEpochRef.current || !isRowVisibleOnScreen(focused.id)) {
        if (key === " " && isFocusedRowTrigger(focused.id)) {
          e.preventDefault();
          suppressSpaceKeyUp = true;
        }
        return;
      }

      if (
        key === " " &&
        opts.onToggleSelect &&
        (!isInteractiveControlFocused(e.target) || isFocusedRowTrigger(focused.id))
      ) {
        e.preventDefault();
        suppressSpaceKeyUp = true;
        opts.onToggleSelect(focused, e.shiftKey);
        return;
      }

      if (key === "o") {
        e.preventDefault();
        opts.onOpen(focused);
        return;
      }

      if (
        key === "Enter" &&
        (!isInteractiveButtonOrLinkFocused() || isFocusedRowTrigger(focused.id))
      ) {
        e.preventDefault();
        opts.onOpen(focused);
        return;
      }

      runItemActionKey(key, e, focused, opts);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " " && suppressSpaceKeyUp) {
        suppressSpaceKeyUp = false;
        e.preventDefault();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      releaseGuard();
    };
  }, [enabled]);

  return {
    focusedId: effectiveFocusedId,
    setFocusedId,
    clearFocus: () => {
      focusedIdRef.current = null;
      setFocusedId(null);
      lastIndexRef.current = -1;
    },
  };
}
