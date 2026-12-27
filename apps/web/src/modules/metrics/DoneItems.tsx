import type { DoneItem } from "@b4work/contracts";
import { agentName } from "@b4work/contracts/agents";
import { capitalize } from "@b4work/contracts/words";
import { Fragment } from "react";
import { dayInWords } from "../../lib/date.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { ShortList } from "./ShortList.tsx";

/** Finished items, the latest first, with who finished them and when. */
export function DoneItems(props: {
  items: readonly DoneItem[];
  /** How many there really are. Very long lists only come in part. */
  total: number;
  /** How many show at first. */
  atFirst?: number;
  todayKey: string;
  hidesAgents?: boolean;
  /** For a list with items of several Spaces. */
  nameOfSpace?: (spaceId: string | null) => string | undefined;
  onOpenItem: (itemId: string) => void;
}) {
  const { todayKey, hidesAgents, nameOfSpace } = props;
  const detailsOf = ({ agentId, spaceId, dateKey }: DoneItem) =>
    (
      [
        !hidesAgents && agentId ? { key: "agent", text: agentName(agentId) } : null,
        nameOfSpace?.(spaceId) ? { key: "space", text: nameOfSpace(spaceId) as string } : null,
        { key: "day", text: capitalize(dayInWords(dateKey, todayKey)) },
      ] as const
    ).filter((part): part is { key: string; text: string } => part !== null);
  return (
    <ShortList entries={props.items} total={props.total} atFirst={props.atFirst}>
      {(shown) => (
        <ul className={LIST_CARD}>
          {shown.map((item) => (
            <li key={item.id} className="flex flex-wrap items-baseline gap-x-3 px-4 py-2">
              <button
                type="button"
                aria-label={
                  item.parentTitle ? `${item.title}, part of ${item.parentTitle}` : undefined
                }
                onClick={() => props.onOpenItem(item.id)}
                className="min-w-0 flex-1 basis-48 rounded text-left text-sm break-words text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Bidi className="b4-bidi">{item.title}</Bidi>
                {item.parentTitle && (
                  <span className="text-ink-secondary">
                    {" "}
                    · <Bidi className="b4-bidi">{item.parentTitle}</Bidi>
                  </span>
                )}
              </button>
              <span className="text-xs text-ink-muted">
                {detailsOf(item).map((part, idx) => (
                  <Fragment key={part.key}>
                    {idx > 0 && " · "}
                    <Bidi className="b4-bidi">{part.text}</Bidi>
                  </Fragment>
                ))}
              </span>
            </li>
          ))}
        </ul>
      )}
    </ShortList>
  );
}
