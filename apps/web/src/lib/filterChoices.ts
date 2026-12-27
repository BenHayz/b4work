import type { BlockedState, SmartViewDueWindow } from "@b4work/contracts";

/** When something is due, to choose from in filters. */
export const DUE_WINDOWS: ReadonlyArray<{
  value: Exclude<SmartViewDueWindow, "any">;
  label: string;
}> = [
  { value: "overdue", label: "Overdue" },
  { value: "today", label: "Today" },
  { value: "next_7d", label: "In the next 7 days" },
];

/** Whether something waits for other items, to choose from in filters. */
export const BLOCKED_STATES: ReadonlyArray<{
  value: Exclude<BlockedState, "all">;
  label: string;
}> = [
  { value: "blocked", label: "Only blocked" },
  { value: "unblocked", label: "Without blocked" },
];
