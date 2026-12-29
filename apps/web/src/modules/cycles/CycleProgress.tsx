import type { BootstrapActiveCycle } from "@b4work/contracts";
import { describeCycle, isCycleBehind } from "@b4work/contracts/cycles";
import { Bidi } from "../../ui/BidiText.tsx";

type Progress = Pick<
  BootstrapActiveCycle,
  | "status"
  | "startDate"
  | "endDate"
  | "totalItems"
  | "completedItems"
  | "inProgressItems"
  | "canceledItems"
  | "remainingMinutes"
  | "unestimatedOpenItems"
  | "addedAfterStart"
  | "finishedSummary"
>;

/** When a cycle is, and how far. */
export function CycleWords(props: {
  cycle: Progress;
  todayKey: string;
  /** For a page about several Spaces. */
  spaceName?: string;
}) {
  const { cycle, todayKey, spaceName } = props;
  return (
    <p className="text-xs text-ink-secondary">
      {spaceName && (
        <>
          <Bidi className="b4-bidi">{spaceName}</Bidi> ·{" "}
        </>
      )}
      {describeCycle(cycle, todayKey).join(" · ")}
      {isCycleBehind(cycle, todayKey) && (
        <>
          {" · "}
          <span title="At this pace, it won't all be done in time" className="text-warning">
            Behind
          </span>
        </>
      )}
    </p>
  );
}

/** How much of a cycle is done. Nothing for one that hasn't started, or that has no items. */
export function CycleBar(props: { cycle: Progress; className?: string }) {
  const { status, totalItems, completedItems } = props.cycle;
  if (totalItems === 0 || status === "upcoming") return null;
  return (
    <div
      aria-hidden="true"
      className={`h-1.5 rounded-full bg-ink-secondary/15 ${props.className ?? ""}`}
    >
      <div
        className="h-full rounded-full bg-accent"
        style={{ width: `${(completedItems / totalItems) * 100}%` }}
      />
    </div>
  );
}
