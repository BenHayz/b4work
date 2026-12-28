import { useSyncExternalStore } from "react";

const DEFAULT_ROOT_FONT_PX = 16;

/** Root font size relative to the 16px default (e.g. 2 at 200% browser text size). */
export function readRootFontScale(): number {
  if (typeof window === "undefined" || typeof document === "undefined") return 1;
  const parsed = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(parsed) && parsed > 0 ? parsed / DEFAULT_ROOT_FONT_PX : 1;
}

/** Notifies when root font size or viewport size changes. */
export function subscribeRootFontScale(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  const observer = typeof MutationObserver !== "undefined" ? new MutationObserver(onChange) : null;
  observer?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["style", "class"],
  });
  return () => {
    window.removeEventListener("resize", onChange);
    observer?.disconnect();
  };
}

/** Reacts to browser root font-size changes so JS layout math scales alongside CSS `rem`. */
export function useRootFontScale(): number {
  return useSyncExternalStore(subscribeRootFontScale, readRootFontScale, () => 1);
}
