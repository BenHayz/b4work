import type { Status, StatusGroup } from "./index.ts";

export interface StatusKind {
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

/** The four kinds that make sense for a subtask (steps don't need "For later"). */
export const SUBTASK_STATUS_GROUPS = ["todo", "in_progress", "done", "canceled"] as const;
export type SubtaskStatusGroup = (typeof SUBTASK_STATUS_GROUPS)[number];

/** Whether nested items in a Space use simple 4-kind steps or the Space's own custom statuses. */
export const SUBTASK_STATUSES_MODES = ["plain", "space"] as const;
export type SubtaskStatusesMode = (typeof SUBTASK_STATUSES_MODES)[number];

/** True when a Space is configured to let nested items use all of the Space's custom statuses. */
export function usesSpaceStatusesForSubtasks(
  space: { settings?: Record<string, unknown> } | null | undefined,
): boolean {
  return space?.settings?.subtaskStatuses === "space";
}

export function statusKind(group: StatusGroup): StatusKind {
  return STATUS_KINDS.find((kind) => kind.group === group) as StatusKind;
}

/** A subtask's status group: steps fold "backlog" ("For later") into "todo". */
export function subtaskStatusGroup(group: StatusGroup): SubtaskStatusGroup {
  return group === "backlog" ? "todo" : group;
}

/** Plain status name for a subtask ("To do", "In progress", "Done", or "Canceled"). */
export function subtaskStatusName(group: StatusGroup): string {
  return statusKind(subtaskStatusGroup(group)).name;
}

/**
 * The plain status choices offered for a subtask in a Space: one per kind present in the Space
 * ("To do", "In progress", "Done", "Canceled"), each backed by the Space's first status of that
 * kind (falling back to the first `backlog` status for "To do" if the Space has no `todo` status).
 */
export function subtaskStatusChoices(statuses: readonly Status[]): Status[] {
  const choices: Status[] = [];
  for (const group of SUBTASK_STATUS_GROUPS) {
    const backed =
      statuses.find((status) => status.group === group) ??
      (group === "todo" ? statuses.find((status) => status.group === "backlog") : undefined);
    if (!backed) continue;
    const kind = statusKind(group);
    choices.push({ ...backed, name: kind.name, group, color: kind.color });
  }
  return choices;
}

/** The plain choice matching a subtask's current status (even if stored on another stage of its kind). */
export function currentSubtaskStatusChoice(
  statuses: readonly Status[],
  statusId: string | null,
): Status | undefined {
  if (!statusId) return undefined;
  const choices = subtaskStatusChoices(statuses);
  const current = statuses.find((status) => status.id === statusId);
  if (!current) return undefined;
  const targetGroup = subtaskStatusGroup(current.group);
  return (
    choices.find((choice) => choice.group === targetGroup) ??
    choices.find((choice) => choice.id === statusId)
  );
}

/**
 * Display name of an item's status: plain kind for subtasks by default, or the Space stage name
 * for top-level items (and for subtasks when the Space enables full statuses for nested items).
 */
export function itemStatusName(
  item: { parentId: string | null },
  status: Pick<Status, "name" | "group"> | null | undefined,
  options?: { fullSubtaskStatuses?: boolean },
): string | null {
  if (!status) return null;
  if (item.parentId !== null && !options?.fullSubtaskStatuses) {
    return subtaskStatusName(status.group);
  }
  return status.name;
}

/** Status choices offered for an item in its Space. */
export function itemStatusChoices(
  statuses: readonly Status[],
  item: { parentId: string | null },
  options?: { fullSubtaskStatuses?: boolean },
): Status[] {
  if (item.parentId !== null && !options?.fullSubtaskStatuses) {
    return subtaskStatusChoices(statuses);
  }
  return [...statuses];
}

/** The status ID currently selected for an item in its status picker. */
export function selectedItemStatusId(
  statuses: readonly Status[],
  item: { parentId: string | null; statusId: string | null },
  options?: { fullSubtaskStatuses?: boolean },
): string {
  if (item.parentId !== null && !options?.fullSubtaskStatuses) {
    return currentSubtaskStatusChoice(statuses, item.statusId)?.id ?? "";
  }
  return item.statusId ?? "";
}

/** Whether there is still something to do about an item with such a status. */
export function isOpenGroup(group: StatusGroup): boolean {
  return group !== "done" && group !== "canceled";
}
