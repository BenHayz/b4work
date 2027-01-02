import type { BootstrapPayload } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { RotateCcw } from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";
import { ApiError, api } from "../lib/api.ts";
import {
  capturePanelFocusOrigin,
  restorePanelFocus,
  useRegisterItemPanel,
} from "../lib/itemPanel.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { isFindBarOpen, isModalOrDialogOpen } from "../lib/shortcutState.ts";
import { useRestore } from "../lib/useRestore.ts";
import { useDeletedDraftView } from "../lib/useTextDraft.ts";
import { Bidi } from "../ui/BidiText.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { LoadError } from "../ui/LoadError.tsx";
import { isModalOpen } from "../ui/useModal.ts";
import { OpenItem } from "./OpenItem.tsx";
import { PanelHeader } from "./PanelHeader.tsx";

/** An item beside the page: everything about it, to read and to change. */
export function ItemPanel(props: {
  itemId: string;
  find?: string;
  onFindConsumed?: () => void;
  bootstrap: BootstrapPayload;
  /** When set, controls whether the panel overlays the page or sits beside it. */
  overlay?: boolean;
  onOpenItem: (itemId: string, find?: string) => void;
  onClose: () => void;
}) {
  const { itemId, overlay, onOpenItem, onClose } = props;
  const panelRef = useRef<HTMLElement | null>(null);
  const latestItemIdRef = useRef(itemId);
  latestItemIdRef.current = itemId;
  useRegisterItemPanel({ itemId, onOpenItem, onClose });
  const { data, error, refetch } = useQuery({
    queryKey: queryKeys.item(itemId),
    queryFn: () => api.getItem(itemId),
  });

  // Move focus into the panel when it opens or switches items so the first Tab lands inside it,
  // while keeping list shortcuts (J/K/X/E) and single-press Escape working right away.
  useLayoutEffect(() => {
    capturePanelFocusOrigin(itemId);
    const panel = panelRef.current;
    const hasScopedFindBar = Boolean(
      document.querySelector('[data-find-bar="app"]') || panel?.querySelector("[data-find-bar]"),
    );
    if (isModalOrDialogOpen() || hasScopedFindBar) return;
    if (panel && !panel.contains(document.activeElement)) {
      panel.focus({ preventScroll: true });
    }
  }, [itemId]);

  useEffect(
    () => () => {
      restorePanelFocus(latestItemIdRef.current);
    },
    [],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const hasScopedFindBar = Boolean(
        document.querySelector('[data-find-bar="app"]') ||
          panelRef.current?.querySelector("[data-find-bar]"),
      );
      if (event.key !== "Escape" || event.defaultPrevented || isModalOpen() || hasScopedFindBar) {
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const isGone = error instanceof ApiError && error.status === 404;
  return (
    <>
      {overlay !== false && (
        <button
          type="button"
          aria-hidden="true"
          tabIndex={-1}
          onClick={onClose}
          className={
            overlay
              ? "fixed inset-0 z-30 bg-black/60 backdrop-blur-xs"
              : "fixed inset-0 z-30 bg-black/60 backdrop-blur-xs md:hidden"
          }
        />
      )}
      {overlay && <OverlayFocusTrap containerRef={panelRef} />}
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-modal is only set when role="dialog" is active in overlay mode */}
      <aside
        ref={panelRef}
        tabIndex={-1}
        role={overlay ? "dialog" : undefined}
        aria-modal={overlay ? true : undefined}
        aria-label="Item"
        data-item-panel
        data-item-panel-id={itemId}
        data-overlay={overlay ? "true" : undefined}
        className={
          overlay === true
            ? "fixed inset-y-0 right-0 z-40 flex w-full max-w-md shrink-0 flex-col border-l border-border-subtle bg-surface-elevated shadow-2xl focus-visible:outline-hidden"
            : overlay === false
              ? "flex w-full shrink-0 flex-col border-l border-border-subtle bg-surface-elevated focus-visible:outline-hidden"
              : "fixed inset-y-0 right-0 z-40 flex w-full max-w-md shrink-0 flex-col border-l border-border-subtle bg-surface-elevated shadow-2xl focus-visible:outline-hidden md:static md:z-auto md:max-w-none md:shadow-none"
        }
      >
        {data && !isGone ? (
          <OpenItem
            key={itemId}
            detail={data}
            find={props.find}
            onFindConsumed={props.onFindConsumed}
            bootstrap={props.bootstrap}
            overlay={overlay}
            onOpenItem={props.onOpenItem}
            onClose={onClose}
          />
        ) : (
          <>
            <PanelHeader onClose={onClose} />
            <div className="p-5 text-sm text-ink-secondary">
              {isGone ? (
                <DeletedItem key={itemId} itemId={itemId} />
              ) : error ? (
                <LoadError
                  message={error instanceof ApiError ? error.message : "Could not load this item."}
                  onRetry={() => void refetch()}
                />
              ) : (
                <p>Loading…</p>
              )}
            </div>
          </>
        )}
      </aside>
    </>
  );
}

/** For an old link, or when someone else deletes the item that is open. */
function DeletedItem({ itemId }: { itemId: string }) {
  const { restore, isBusy } = useRestore();
  const { hasUnsaved } = useDeletedDraftView(itemId);
  const messageRef = useRef<HTMLDivElement | null>(null);
  const { data, isPending } = useQuery({
    queryKey: queryKeys.trash("item", itemId),
    queryFn: () => api.listTrash({ entityType: "item", idPrefix: itemId }),
  });
  const entry = data?.entries[0];

  useEffect(() => {
    if (isPending || isModalOrDialogOpen() || isFindBarOpen()) return;
    messageRef.current?.focus({ preventScroll: true });
  }, [isPending]);

  if (isPending) return null;
  // The server refuses to look for something that can't be an ID, such as the end of a broken link.
  if (!entry) {
    return (
      <div
        ref={messageRef}
        tabIndex={-1}
        role="status"
        className="rounded-md focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
      >
        <p>There is no such item.</p>
      </div>
    );
  }
  return (
    <div
      ref={messageRef}
      tabIndex={-1}
      role="status"
      className="space-y-3 rounded-md focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
    >
      <p>
        {hasUnsaved ? (
          entry.parentSpaceDeleted ? (
            <>
              “<Bidi>{entry.title}</Bidi>” was deleted while you were writing.
            </>
          ) : (
            <>
              “<Bidi>{entry.title}</Bidi>” was deleted while you were writing. Restore it, and your
              text is saved.
            </>
          )
        ) : (
          <>
            “<Bidi>{entry.title}</Bidi>” is in the trash.
          </>
        )}
      </p>
      {entry.parentSpaceDeleted ? (
        <p>
          {hasUnsaved
            ? "To get it back and save your text, restore its Space first."
            : "To get it back, restore its Space first."}
        </p>
      ) : (
        <button
          type="button"
          disabled={isBusy}
          onClick={() => restore(entry)}
          className={SECONDARY_BUTTON}
        >
          <RotateCcw className="h-3.5 w-3.5" />
          Restore
        </button>
      )}
    </div>
  );
}

const OVERLAY_FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function isOverlayFocusable(el: HTMLElement, root: HTMLElement): boolean {
  if (el.closest("[hidden], [inert]") !== null) return false;
  if (el.getAttribute("aria-hidden") === "true") return false;
  if (el.tabIndex < 0) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  for (let node = el.parentElement; node && node !== root; node = node.parentElement) {
    if (window.getComputedStyle(node).display === "none") return false;
  }
  return true;
}

/** Keeps Tab / Shift+Tab cycling within the overlay item dialog while preserving inner navigation. */
function OverlayFocusTrap({ containerRef }: { containerRef: { current: HTMLElement | null } }) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.defaultPrevented || isModalOpen()) return;
      const container = containerRef.current;
      if (!container) return;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (active?.closest("[data-find-bar]")) return;
      const focusables = Array.from(
        container.querySelectorAll<HTMLElement>(OVERLAY_FOCUSABLE_SELECTOR),
      ).filter((el) => isOverlayFocusable(el, container));
      if (focusables.length === 0) {
        event.preventDefault();
        container.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0] as HTMLElement;
      const last = focusables[focusables.length - 1] as HTMLElement;
      if (!active || !container.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus({ preventScroll: true });
        return;
      }
      if (event.shiftKey) {
        if (active === first || active === container) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (active === last || active === container) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [containerRef]);

  return null;
}
