import type { ItemPriority } from "@b4work/contracts";

interface PriorityChoice {
  value: ItemPriority;
  label: string;
  /** For the dot in front of a group of items. */
  color: string;
}

/** From what comes first to what can wait. */
export const PRIORITIES: readonly PriorityChoice[] = [
  { value: "urgent", label: "Urgent", color: "#346bf1" },
  { value: "high", label: "High", color: "#fe9a00" },
  { value: "medium", label: "Medium", color: "#0ea5e9" },
  { value: "low", label: "Low", color: "#a3a3a3" },
  { value: "none", label: "No priority", color: "#737373" },
];
