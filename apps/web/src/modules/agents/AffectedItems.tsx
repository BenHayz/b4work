import type { ProposalAffected } from "@b4work/contracts";
import { useState } from "react";

const PREVIEW_COUNT = 5;

/** Names the items that a request would touch, so that a yes never rests on the agent's own words. */
export function AffectedItems(props: {
  affected: ProposalAffected;
  /** What it is about is said already. */
  hideLabel: boolean;
  requestTitle: string;
  onOpenItem: (itemId: string) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const { label, total, items } = props.affected;
  const missing = items.filter((item) => item.title === null).length;
  // Never hide a single item behind a button that takes the same space.
  const collapsible = items.length > PREVIEW_COUNT + 1;
  const shown = collapsible && !showAll ? items.slice(0, PREVIEW_COUNT) : items;

  return (
    <div className="space-y-1 text-xs">
      {!props.hideLabel && <p className="text-ink-primary">{label}</p>}
      {missing > 0 && (
        <p className="text-amber-200">
          {missing === 1 ? "1 item no longer exists" : `${missing} items no longer exist`}, so
          approving will fail.
        </p>
      )}
      {shown.length > 0 && (
        <ul
          aria-label={`Items affected by ${props.requestTitle}`}
          className="max-h-80 space-y-0.5 overflow-y-auto border-l border-border-strong pl-2.5"
        >
          {shown.map((item) => (
            <li key={item.id} className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              {item.title === null ? (
                <span className="text-amber-200">No longer exists</span>
              ) : (
                <button
                  type="button"
                  onClick={() => props.onOpenItem(item.id)}
                  className="b4-bidi max-w-full truncate text-left text-ink-primary hover:underline"
                >
                  {item.title}
                </button>
              )}
              {item.context && <span className="b4-bidi text-ink-muted">{item.context}</span>}
            </li>
          ))}
        </ul>
      )}
      {collapsible && (
        <button
          type="button"
          aria-expanded={showAll}
          onClick={() => setShowAll((value) => !value)}
          className="text-ink-secondary hover:text-ink-primary hover:underline"
        >
          {showAll
            ? "Show fewer"
            : total > items.length
              ? `Show ${items.length} of ${total}`
              : `Show all ${total}`}
        </button>
      )}
    </div>
  );
}
