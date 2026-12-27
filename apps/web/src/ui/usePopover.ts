import { useEffect, useRef, useState } from "react";

/**
 * Opens and closes something under its button. Escape, a click elsewhere, and moving on with the Tab
 * key close it.
 */
export function usePopover<T extends HTMLElement = HTMLDivElement>(options?: {
  /** Runs synchronously before Escape or an outside interaction closes the popover. */
  onClose?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const contentRef = useRef<T | null>(null);
  const onCloseRef = useRef(options?.onClose);
  onCloseRef.current = options?.onClose;

  useEffect(() => {
    if (!open) return;
    const closeFromOutside = (e: Event) => {
      const target = e.target as Node | null;
      if (rootRef.current?.contains(target) || contentRef.current?.contains(target)) return;
      onCloseRef.current?.();
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Closes only this, not the panel or dialog it is in
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current?.();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", closeFromOutside);
    document.addEventListener("mousedown", closeFromOutside);
    document.addEventListener("focusin", closeFromOutside);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", closeFromOutside);
      document.removeEventListener("mousedown", closeFromOutside);
      document.removeEventListener("focusin", closeFromOutside);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  return { open, setOpen, rootRef, triggerRef, contentRef };
}
