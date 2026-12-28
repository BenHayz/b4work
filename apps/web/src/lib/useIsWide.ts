import { useSyncExternalStore } from "react";

const WIDE = "(min-width: 48rem)";

/** Whether there is room for the sidebar beside the page. In class names, this is `md:`. */
export const isWide = (): boolean => window.matchMedia(WIDE).matches;

function subscribe(onChange: () => void): () => void {
  const query = window.matchMedia(WIDE);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

export function useIsWide(): boolean {
  return useSyncExternalStore(subscribe, isWide);
}
