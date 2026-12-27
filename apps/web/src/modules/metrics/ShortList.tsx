import { type ReactNode, useState } from "react";
import { QUIET_BUTTON } from "../../ui/buttonStyles.ts";

/** The latest few of a long list, until someone wants to see more. */
export function ShortList<Entry>(props: {
  entries: readonly Entry[];
  /** How many there really are. Very long lists only come in part. */
  total: number;
  /** How many show at first. */
  atFirst?: number;
  children: (shown: readonly Entry[]) => ReactNode;
}) {
  const { entries, total, atFirst = 10 } = props;
  const [showsAll, setShowsAll] = useState(false);
  return (
    <>
      {props.children(showsAll ? entries : entries.slice(0, atFirst))}
      {!showsAll && entries.length > atFirst && (
        <button type="button" onClick={() => setShowsAll(true)} className={QUIET_BUTTON}>
          {entries.length < total ? `Show the latest ${entries.length}` : `Show all ${total}`}
        </button>
      )}
    </>
  );
}
