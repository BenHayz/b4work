import type { ItemPriority } from "@b4work/contracts";

/** No red here on purpose: priority says what to do first, not that something is wrong. */
const PRIORITY_STYLE: Record<Exclude<ItemPriority, "none">, string> = {
  low: "bg-surface-card text-ink-secondary",
  medium: "bg-sky-500/15 text-sky-300",
  high: "bg-amber-500/15 text-amber-200",
  urgent: "bg-accent/15 text-link",
};

export function PriorityBadge(props: { priority: ItemPriority }) {
  if (props.priority === "none") return null;
  return (
    <span
      className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium uppercase ${PRIORITY_STYLE[props.priority]}`}
    >
      {props.priority}
    </span>
  );
}
