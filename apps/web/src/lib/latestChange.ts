import type { Query, QueryClient } from "@tanstack/react-query";

/** Counts what the server says has changed. */
let changeCount = 0;

/** How far that was when each query last began to load. */
const countAtStart = new WeakMap<Query, number>();

export function countChange(): void {
  changeCount += 1;
}

export function watchLoads(queryClient: QueryClient): void {
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "fetch") {
      countAtStart.set(event.query, changeCount);
    }
  });
}

/**
 * Whether a query began to load after the server's latest message, so that what the message is about
 * is in there already. That is how it goes after a change made on this page: the message comes first,
 * then the answer that it is saved, and with that the page loads everything again by itself.
 */
export function hasLatestChange(query: Query): boolean {
  const { fetchStatus, isInvalidated } = query.state;
  return countAtStart.get(query) === changeCount && (fetchStatus !== "idle" || !isInvalidated);
}
