import { useEffect, useLayoutEffect, useRef } from "react";
import { usePopover } from "./usePopover.ts";

/** Room between a menu and the edge of the window. */
const MARGIN = 8;

const itemsOf = (menu: HTMLElement | null) =>
  Array.from(menu?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)') ?? []);

/**
 * A popover with a menu, which the arrow keys move through. Entries need the role of a menu item. If
 * there is no room below the button, the menu gets the attribute `data-above`, and if there is none
 * on its side, `data-flipped`.
 */
export function useMenu(options?: {
  /** Pauses menu arrow/Tab handling and auto-focusing the first entry (e.g. for an inline field). */
  paused?: boolean;
  onClose?: () => void;
}) {
  const paused = options?.paused ?? false;
  const { open, setOpen, rootRef, triggerRef } = usePopover({ onClose: options?.onClose });
  const menuRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const button = triggerRef.current?.getBoundingClientRect();
    if (!open || !menu || !button) return;
    menu.style.maxHeight = "";
    const spaceBelow = Math.max(0, window.innerHeight - button.bottom);
    const spaceAbove = Math.max(0, button.top);
    const height = menu.offsetHeight + MARGIN;
    const openAbove = height > spaceBelow && spaceAbove > spaceBelow;
    menu.toggleAttribute("data-above", openAbove);
    menu.removeAttribute("data-flipped");
    const { left, right } = menu.getBoundingClientRect();
    menu.toggleAttribute("data-flipped", left < 0 || right > window.innerWidth);
    const available = (openAbove ? spaceAbove : spaceBelow) - MARGIN * 2;
    if (menu.offsetHeight > 0 && available > 0 && menu.offsetHeight > available) {
      menu.style.maxHeight = `${Math.max(120, Math.floor(available))}px`;
    }
    if (paused) return;
    const items = itemsOf(menu);
    // A menu that starts with a choice opens at the current one
    const isChoice = items[0]?.hasAttribute("aria-checked");
    const current = items.find((item) => item.getAttribute("aria-checked") === "true");
    // Right away, because a later moment would take the focus from an entry that someone is on
    ((isChoice && current) || items[0])?.focus();
  }, [open, paused, triggerRef]);

  useEffect(() => {
    if (!open || paused) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Tab") {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
      const items = itemsOf(menuRef.current);
      if (items.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const last = items.length - 1;
      const next = {
        ArrowDown: current === last ? 0 : current + 1,
        ArrowUp: current <= 0 ? last : current - 1,
        Home: 0,
        End: last,
      }[e.key as "ArrowDown" | "ArrowUp" | "Home" | "End"];
      items[next]?.focus();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, paused, setOpen, triggerRef]);

  return { open, setOpen, rootRef, triggerRef, menuRef };
}
