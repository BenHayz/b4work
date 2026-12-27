import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

export interface OpenItemPanel {
  itemId: string;
  onOpenItem: (itemId: string) => void;
  onClose: () => void;
}

interface PanelEntry {
  id: symbol;
  panel: OpenItemPanel;
}

const panelEntries: PanelEntry[] = [];
const panelListeners = new Set<() => void>();
let currentPanel: OpenItemPanel | null = null;

/** Enabled keyboard-navigable lists, so an open item knows whether a list owns its keys. */
const activeListItems = new Map<symbol, ReadonlySet<string>>();

function notifyPanelListeners(): void {
  const top = panelEntries[panelEntries.length - 1]?.panel ?? null;
  if (top === null) {
    if (currentPanel === null) return;
    currentPanel = null;
  } else if (currentPanel?.itemId === top.itemId) {
    currentPanel.onOpenItem = top.onOpenItem;
    currentPanel.onClose = top.onClose;
    return;
  } else {
    currentPanel = { ...top };
  }
  for (const listener of panelListeners) listener();
}

function subscribePanel(listener: () => void): () => void {
  panelListeners.add(listener);
  return () => {
    panelListeners.delete(listener);
  };
}

export function getOpenItemPanel(): OpenItemPanel | null {
  return currentPanel;
}

export function useOpenItemPanel(): OpenItemPanel | null {
  return useSyncExternalStore(subscribePanel, getOpenItemPanel, getOpenItemPanel);
}

/**
 * Registers the open item panel so active lists keep their keyboard frame aligned with the open
 * item, act on it with list keys, step through the list with J/K, and close when the list empties.
 */
export function useRegisterItemPanel(panel: OpenItemPanel | null): void {
  const entryIdRef = useRef<symbol | null>(null);
  const callbacksRef = useRef<{
    onOpenItem: (itemId: string) => void;
    onClose: () => void;
  } | null>(null);
  callbacksRef.current = panel ? { onOpenItem: panel.onOpenItem, onClose: panel.onClose } : null;
  const itemId = panel?.itemId ?? null;

  useLayoutEffect(() => {
    if (!itemId) {
      if (entryIdRef.current) {
        const idx = panelEntries.findIndex((entry) => entry.id === entryIdRef.current);
        if (idx !== -1) panelEntries.splice(idx, 1);
        entryIdRef.current = null;
        notifyPanelListeners();
      }
      return;
    }
    if (!entryIdRef.current) entryIdRef.current = Symbol("itemPanel");
    const id = entryIdRef.current;
    const registered: OpenItemPanel = {
      itemId,
      onOpenItem: (nextId) => callbacksRef.current?.onOpenItem(nextId),
      onClose: () => callbacksRef.current?.onClose(),
    };
    const existingIdx = panelEntries.findIndex((entry) => entry.id === id);
    if (existingIdx !== -1) {
      panelEntries[existingIdx] = { id, panel: registered };
    } else {
      panelEntries.push({ id, panel: registered });
    }
    notifyPanelListeners();
  }, [itemId]);

  useLayoutEffect(
    () => () => {
      if (!entryIdRef.current) return;
      const idx = panelEntries.findIndex((entry) => entry.id === entryIdRef.current);
      if (idx !== -1) panelEntries.splice(idx, 1);
      entryIdRef.current = null;
      notifyPanelListeners();
    },
    [],
  );
}

export function registerActiveList(id: symbol, itemIds: ReadonlySet<string>): void {
  activeListItems.set(id, itemIds);
}

export function unregisterActiveList(id: symbol): void {
  activeListItems.delete(id);
}

export function isItemInActiveList(itemId: string): boolean {
  for (const ids of activeListItems.values()) {
    if (ids.has(itemId)) return true;
  }
  return false;
}

/** Whether an item is open beside the page. */
export function isItemPanelOpen(): boolean {
  return currentPanel !== null || document.querySelector("[data-item-panel]") !== null;
}

/** The item currently open beside the page, if known. */
export function getOpenItemId(): string | null {
  if (currentPanel) return currentPanel.itemId;
  return document.querySelector("[data-item-panel]")?.getAttribute("data-item-panel-id") || null;
}
