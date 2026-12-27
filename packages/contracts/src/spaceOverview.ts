import type { SpaceOverview } from "./index.ts";

export type OpenItemFact = Exclude<keyof SpaceOverview["open"], "total">;

/** What is worth knowing about the open items of a Space, and the words for it. */
export const OPEN_ITEM_FACTS: ReadonlyArray<{ key: OpenItemFact; label: string }> = [
  { key: "overdue", label: "Overdue" },
  { key: "dueNext7Days", label: "Due in the next 7 days" },
  { key: "blocked", label: "Blocked" },
  { key: "withAgents", label: "With agents" },
  { key: "withOthers", label: "Waiting on someone else" },
  { key: "later", label: "For later" },
];
