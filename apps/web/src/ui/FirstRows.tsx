import { type ReactNode, useState } from "react";
import { LIST_CARD } from "./listStyles.ts";

/** How many show at first, so that what comes below a list stays in sight. */
const FIRST = 5;

/** The first rows of a list, and a button that shows the others. */
export function FirstRows<Entry>(props: {
  entries: readonly Entry[];
  /** How many there really are. Very long lists only come in part. */
  total?: number;
  /** Optional link to the full list when only part of `total` is loaded. */
  allLink?: ReactNode;
  children: (entry: Entry) => ReactNode;
}) {
  const { entries, total = entries.length, allLink } = props;
  const [showsAll, setShowsAll] = useState(false);
  // One more is no longer than the button that would show it
  const isLong = entries.length > FIRST + 1;
  const isCut = entries.length < total;
  const all = isCut ? `${entries.length} of ${total}` : `all ${total}`;
  return (
    <div className={LIST_CARD}>
      {(isLong && !showsAll ? entries.slice(0, FIRST) : entries).map(props.children)}
      {(isLong || (isCut && allLink)) && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
          {isLong ? (
            <button
              type="button"
              aria-expanded={showsAll}
              onClick={() => setShowsAll((v) => !v)}
              className="rounded text-left text-ink-secondary focus-visible:outline-hidden hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
            >
              {showsAll ? `Show the first ${FIRST}` : `Show ${all}`}
            </button>
          ) : (
            <span className="text-ink-muted">
              Showing {entries.length} of {total}
            </span>
          )}
          {isCut && allLink}
        </div>
      )}
    </div>
  );
}
