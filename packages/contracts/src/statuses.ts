import type { StatusGroup } from "./index.ts";

interface StatusKind {
  group: StatusGroup;
  name: string;
  about: string;
  color: string;
}

/** The kinds of statuses, in the order in which items go through them. */
export const STATUS_KINDS: readonly StatusKind[] = [
  { group: "backlog", name: "For later", about: "Not planned yet.", color: "#64748b" },
  { group: "todo", name: "To do", about: "Ready to start.", color: "#3b82f6" },
  { group: "in_progress", name: "In progress", about: "Someone is on it.", color: "#f59e0b" },
  { group: "done", name: "Done", about: "Finished.", color: "#10b981" },
  { group: "canceled", name: "Canceled", about: "Closed, but not finished.", color: "#ef4444" },
];

export function statusKind(group: StatusGroup): StatusKind {
  return STATUS_KINDS.find((kind) => kind.group === group) as StatusKind;
}

/** Whether there is still something to do about an item with such a status. */
export function isOpenGroup(group: StatusGroup): boolean {
  return group !== "done" && group !== "canceled";
}
