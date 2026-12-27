import { lazyRetry } from "../lib/lazyRetry.tsx";

// The editor is large, so it only loads once someone is about to write.
export const LazyPageEditor = lazyRetry(() =>
  import("./PageEditor.tsx").then((m) => ({ default: m.PageEditor })),
);

/** Starts loading the editor chunk in the background without throwing on transient errors. */
export function prepareEditor(): void {
  void LazyPageEditor.preload().catch(() => {});
}
