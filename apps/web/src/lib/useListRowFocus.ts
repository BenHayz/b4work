import {
  type FocusEvent as ReactFocusEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import { isItemPanelOpen } from "./itemPanel.ts";
import { isFindBarOpen, isModalOrDialogOpen } from "./shortcutState.ts";

interface ActiveRow {
  id: string;
  index: number;
  action: string | null;
  pathname: string;
}

export interface UseListRowFocusOptions {
  /** Ordered IDs of the rows currently rendered inside `containerRef`. */
  itemIds: readonly string[];
  /** Element to focus if the last item leaves and this list/section becomes empty. */
  emptyFallbackRef?: RefObject<HTMLElement | null>;
  /** Changing this resets tracked row state (e.g. switching tabs, views, or days). */
  resetKey?: string;
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function isFocusLost(): boolean {
  const active = document.activeElement;
  return (
    !active ||
    active === document.body ||
    active === document.documentElement ||
    !active.isConnected
  );
}

function findTargetInRow(row: HTMLElement, action: string | null): HTMLElement | null {
  if (action) {
    const exact = row.querySelector<HTMLElement>(
      `[data-row-action="${escapeAttrValue(action)}"]:not(:disabled)`,
    );
    if (exact) return exact;
  }
  return (
    row.querySelector<HTMLElement>('[data-row-action="open"]:not(:disabled)') ??
    row.querySelector<HTMLElement>("[data-kb-row-title]:not(:disabled)") ??
    row.querySelector<HTMLElement>("button:not(:disabled), a[href]")
  );
}

/**
 * Keeps keyboard focus in place when a button inside a list row removes that row from the list
 * (such as completing an item, scheduling it for today, snoozing it, or adding it to a plan).
 * Hands focus to the same button on the next row, the previous row when the last one leaves,
 * or `emptyFallbackRef` (falling back to a nearby heading/control) when the list empties.
 */
export function useListRowFocus<T extends HTMLElement = HTMLDivElement>(
  options: UseListRowFocusOptions,
) {
  const { itemIds, emptyFallbackRef, resetKey } = options;
  const containerRef = useRef<T | null>(null);
  const activeRef = useRef<ActiveRow | null>(null);
  const prevResetKeyRef = useRef(resetKey);
  const emptyFallbackRefLatest = useRef(emptyFallbackRef);
  emptyFallbackRefLatest.current = emptyFallbackRef;

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      if (!activeRef.current) return;
      const target = event.target as HTMLElement | null;
      if (!target || containerRef.current?.contains(target)) return;
      // Menus, action pickers, dialogs, and the bulk bar open temporarily from a row control.
      if (
        target.closest(
          'dialog[open], [role="menu"], [role="dialog"], [role="listbox"], [data-bulk-bar]',
        )
      ) {
        return;
      }
      activeRef.current = null;
    };
    document.addEventListener("focusin", onFocusIn, true);
    return () => document.removeEventListener("focusin", onFocusIn, true);
  }, []);

  useLayoutEffect(() => {
    if (prevResetKeyRef.current !== resetKey) {
      prevResetKeyRef.current = resetKey;
      activeRef.current = null;
      return;
    }
    const active = activeRef.current;
    if (!active) return;

    const currentIndex = itemIds.indexOf(active.id);
    if (currentIndex >= 0) {
      activeRef.current = { ...active, index: currentIndex };
      return;
    }

    activeRef.current = null;
    if (active.pathname !== window.location.pathname) return;
    if (isItemPanelOpen() || isModalOrDialogOpen() || isFindBarOpen()) return;
    if (!isFocusLost()) return;

    const container = containerRef.current;
    if (itemIds.length > 0 && container) {
      const nextIdx = Math.min(Math.max(0, active.index), itemIds.length - 1);
      const nextId = itemIds[nextIdx];
      if (nextId) {
        const row = container.querySelector<HTMLElement>(
          `[data-row-id="${escapeAttrValue(nextId)}"]`,
        );
        const target = row ? findTargetInRow(row, active.action) : null;
        if (target) {
          activeRef.current = {
            id: nextId,
            index: nextIdx,
            action:
              target.closest<HTMLElement>("[data-row-action]")?.dataset.rowAction ?? active.action,
            pathname: window.location.pathname,
          };
          target.focus();
          return;
        }
      }
    }

    const fallback = emptyFallbackRefLatest.current?.current;
    if (fallback?.isConnected && !fallback.hasAttribute("disabled")) {
      fallback.focus();
      return;
    }
    const nearby =
      container
        ?.closest("section")
        ?.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled), a[href]") ??
      document.querySelector<HTMLElement>(
        "main [data-row-id] [data-row-action='open']:not(:disabled), main button:not(:disabled), main input:not(:disabled)",
      );
    nearby?.focus();
  }, [itemIds, resetKey]);

  // If the entire section unmounts because its last row left, still move focus off <body>.
  useEffect(
    () => () => {
      const active = activeRef.current;
      activeRef.current = null;
      if (!active || active.pathname !== window.location.pathname) return;
      if (isItemPanelOpen() || isModalOrDialogOpen() || isFindBarOpen()) return;
      if (!isFocusLost()) return;
      const fallback = emptyFallbackRefLatest.current?.current;
      if (fallback?.isConnected && !fallback.hasAttribute("disabled")) {
        fallback.focus();
        return;
      }
      const nearby = document.querySelector<HTMLElement>(
        "main [data-row-id] [data-row-action='open']:not(:disabled), main button:not(:disabled), main input:not(:disabled)",
      );
      nearby?.focus();
    },
    [],
  );

  function onFocusCapture(event: ReactFocusEvent<HTMLElement>): void {
    const target = event.target as HTMLElement | null;
    const row = target?.closest<HTMLElement>("[data-row-id]");
    const id = row?.dataset.rowId;
    if (!id) return;
    const index = itemIds.indexOf(id);
    if (index < 0) return;
    const action = target?.closest<HTMLElement>("[data-row-action]")?.dataset.rowAction ?? null;
    activeRef.current = { id, index, action, pathname: window.location.pathname };
  }

  return { containerRef, onFocusCapture };
}
