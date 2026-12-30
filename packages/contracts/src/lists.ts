/** Default auto-created list name whenever a new Space is created. */
export const DEFAULT_LIST_NAME = "General";

/** Filter sentinel matching items not assigned to any List (legacy/unassigned). */
export const NO_LIST_FILTER = "none";

/** Such as "2 of 10 done", or null when there are no counted items yet. */
export function describeListProgress(done: number, total: number): string | null {
  if (total <= 0) return null;
  return `${done} of ${total} done`;
}
