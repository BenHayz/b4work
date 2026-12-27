import type { BootstrapActiveCycle } from "@b4work/contracts";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTodayDateKey } from "../../lib/date.ts";
import { SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { CycleBar, CycleWords } from "./CycleProgress.tsx";
import { FinishCycleDialog } from "./FinishCycleDialog.tsx";

/** Cycles on a page that is about more than them. Each one leads to its items. */
export function CycleSummaries(props: {
  cycles: readonly BootstrapActiveCycle[];
  /** For a page about several Spaces. */
  showsSpace?: boolean;
}) {
  const todayKey = useTodayDateKey();
  const [finishing, setFinishing] = useState<BootstrapActiveCycle | null>(null);
  return (
    <>
      <ul className={LIST_CARD}>
        {props.cycles.map((cycle) => (
          <li key={cycle.id} className="space-y-2 px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <div className="min-w-0 flex-1 basis-56">
                <Link
                  to="/s/$slug"
                  params={{ slug: cycle.spaceSlug }}
                  search={{ view: "cycles", cycle: cycle.id }}
                  className="b4-bidi block max-w-full truncate rounded text-sm text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {cycle.name}
                </Link>
                <CycleWords
                  cycle={cycle}
                  todayKey={todayKey}
                  spaceName={props.showsSpace ? cycle.spaceName : undefined}
                />
              </div>
              {cycle.status === "overdue" && (
                <button
                  type="button"
                  aria-label={`Finish "${cycle.name}"`}
                  onClick={() => setFinishing(cycle)}
                  className={SECONDARY_BUTTON}
                >
                  Finish...
                </button>
              )}
            </div>
            <CycleBar cycle={cycle} />
          </li>
        ))}
      </ul>
      {finishing && (
        <FinishCycleDialog
          cycle={finishing}
          openItems={finishing.totalItems - finishing.completedItems}
          onClose={() => setFinishing(null)}
        />
      )}
    </>
  );
}
