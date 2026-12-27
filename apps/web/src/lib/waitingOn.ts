import type { WaitingOn, WaitingOnFilter } from "@b4work/contracts";

interface WaitingOnChoice {
  value: WaitingOnFilter;
  label: string;
  /** For the dot in front of a group of items. */
  color: string;
}

const WAITING_ON: readonly WaitingOnChoice[] = [
  { value: "me", label: "Me", color: "#fe9a00" },
  { value: "agent", label: "Agent", color: "#346bf1" },
  { value: "other", label: "Someone else", color: "#06b6d4" },
  { value: "date", label: "A later date", color: "#8b5cf6" },
  { value: "none", label: "Nobody", color: "#737373" },
];

/** Who or what an item can wait on. Agents are only a choice where they are switched on, or in use. */
export function waitingOnChoices(showAgent: boolean): readonly WaitingOnChoice[] {
  return showAgent ? WAITING_ON : WAITING_ON.filter((choice) => choice.value !== "agent");
}

export function waitingOnLabel(who: WaitingOn | null): string {
  return WAITING_ON.find((choice) => choice.value === (who ?? "none"))?.label ?? "Nobody";
}
