import type { Item, SpaceWithMeta } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useSettled } from "../lib/useSettled.ts";
import { Bidi } from "./BidiText.tsx";
import { Dialog } from "./Dialog.tsx";
import { Badge } from "./ItemBadges.tsx";
import { LIST_CARD } from "./listStyles.ts";
import { SearchField } from "./SearchField.tsx";

const MOST_ITEMS = 30;

/** Asks for one item. The open ones of a Space are there right away, and a search finds all others. */
export function PickItemDialog(props: {
  title: string;
  /** What it is for. */
  children?: ReactNode;
  spaces: readonly SpaceWithMeta[];
  spaceId: string | null;
  /** The one that is picked now. */
  pickedId?: string | null;
  /** Leaves out what is done. */
  onlyOpen?: boolean;
  /** Restricts both initial results and search results to `spaceId` (including `null` for No Space). */
  sameSpaceOnly?: boolean;
  /** Leaves out these, because they make no sense. */
  without?: readonly string[];
  /** Other buttons. */
  actions?: ReactNode;
  onPick: (item: Item) => void;
  onClose: () => void;
}) {
  const { spaceId, pickedId, onlyOpen = false, sameSpaceOnly = false, without = [] } = props;
  const [search, setSearch] = useState("");
  const typed = search.trim();
  const settled = useSettled(typed);
  const spaceScope = sameSpaceOnly ? { spaceId } : { spaceId: spaceId ?? undefined };
  const params = typed
    ? {
        ...(sameSpaceOnly ? { spaceId } : {}),
        titleContains: settled || typed,
        includeCompleted: !onlyOpen,
      }
    : { ...spaceScope, includeCompleted: false };
  const { data } = useQuery({
    queryKey: [...queryKeys.itemsPrefix, "to-pick", params],
    queryFn: () => api.listItems({ ...params, limit: MOST_ITEMS }),
    placeholderData: (before) => before,
  });
  const items = data?.items.filter((item) => !without.includes(item.id));

  return (
    <Dialog title={props.title} onClose={props.onClose} actions={props.actions}>
      {props.children}
      <div className="flex">
        <SearchField label="Search items" value={search} onChange={setSearch} fill />
      </div>
      {!items ? (
        <p>Loading…</p>
      ) : items.length === 0 ? (
        <p>{typed ? "No items match." : "There are no open items here. Search for others."}</p>
      ) : (
        <ul aria-label="Items" className={`${LIST_CARD} max-h-72 overflow-y-auto`}>
          {items.map((item) => {
            const space = props.spaces.find((entry) => entry.space.id === item.spaceId)?.space;
            return (
              <li key={item.id}>
                <button
                  type="button"
                  aria-current={item.id === pickedId}
                  onClick={() => {
                    props.onPick(item);
                    props.onClose();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-ink-primary -outline-offset-2 hover:bg-surface-hover aria-[current=true]:font-semibold forced-colors:aria-[current=true]:bg-[Highlight] forced-colors:aria-[current=true]:text-[HighlightText] forced-colors:aria-[current=true]:[&_span]:text-[HighlightText]"
                >
                  <span
                    className={`b4-bidi min-w-0 flex-1 truncate ${
                      item.completedAt ? "text-ink-secondary line-through" : ""
                    }`}
                  >
                    {item.title}
                  </span>
                  {item.completedAt && <Badge>Done</Badge>}
                  {space && space.id !== spaceId && (
                    <Badge>
                      <Bidi className="b4-bidi">{space.name}</Bidi>
                    </Badge>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Dialog>
  );
}
