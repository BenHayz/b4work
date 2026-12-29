import type { Item, Label, Space } from "@b4work/contracts";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { ListItemsParams } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import type { ItemActions } from "../lib/useItemActions.ts";
import { useItemPages } from "../lib/useItemPages.ts";
import { useListRowFocus } from "../lib/useListRowFocus.ts";
import { placesInLongList } from "../lib/useNearScreen.ts";
import { useSettled } from "../lib/useSettled.ts";
import { QUIET_BUTTON } from "./buttonStyles.ts";
import { ItemBadges } from "./ItemBadges.tsx";
import { ItemRow } from "./ItemRow.tsx";
import { LoadError } from "./LoadError.tsx";
import { SearchField } from "./SearchField.tsx";

/** Open items to add somewhere, several of them after each other. The most urgent ones come first. */
export function ItemPicker(props: {
  /** Says what they are added to. */
  label: string;
  searchLabel: string;
  /** Which items there are to choose from. */
  params: ListItemsParams;
  /** Another choice of these, next to the search. */
  filter?: ReactNode;
  isFiltered?: boolean;
  /** Optional status line shown below the search bar (e.g. day capacity while planning). */
  statusBar?: ReactNode;
  /** Not for an item that was just added, which stays in the list until that is loaded again. */
  canAdd: (item: Item, activeBlockerCounts: Record<string, number>) => boolean;
  /** The buttons that add an item. */
  addButtons: (item: Item) => ReactNode;
  /** What it says without any items, and when none match. */
  emptyText: string;
  noMatchText: string;
  actions: ItemActions;
  labelById: ReadonlyMap<string, Label>;
  /** Where items of several Spaces show together. */
  spaceOf?: (item: Item) => Space | undefined;
  onOpenItem: (itemId: string) => void;
  onClose: () => void;
}) {
  const { actions } = props;
  const rootRef = useRef<HTMLElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    rootRef.current?.scrollIntoView({ block: "center" });
    // On a touch screen, the keyboard would cover the list
    if (!window.matchMedia("(pointer: coarse)").matches) {
      searchRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const [search, setSearch] = useState("");
  const typedText = search.trim();
  const settledText = useSettled(typedText);
  const found = useItemPages({
    queryKey: queryKeys.itemPicker(),
    params: {
      ...props.params,
      titleContains: (typedText && settledText) || props.params.titleContains,
      includeCompleted: false,
      urgentFirst: true,
    },
    enabled: true,
  });
  // While the answer to another search is on its way, the last one stays on screen
  const lastFound = useRef(found);
  if (found.isLoaded) lastFound.current = found;
  const { items, activeBlockerCounts, isLoaded } = lastFound.current;

  const choices = useMemo(() => {
    const cannotStart = (item: Item) =>
      Boolean(activeBlockerCounts[item.id]) ||
      item.waitingOn === "agent" ||
      item.waitingOn === "other";
    return items
      .filter((item) => item.completedAt === null && props.canAdd(item, activeBlockerCounts))
      .sort((a, b) => Number(cannotStart(a)) - Number(cannotStart(b)));
  }, [items, activeBlockerCounts, props.canAdd]);
  const choiceIds = useMemo(() => choices.map((item) => item.id), [choices]);
  const places = useMemo(() => placesInLongList(choices), [choices]);
  const rowFocus = useListRowFocus({
    itemIds: choiceIds,
    emptyFallbackRef: searchRef,
    resetKey: settledText,
  });

  return (
    <section
      ref={rootRef}
      aria-label={props.label}
      className="rounded-lg border border-accent/60 bg-surface-elevated"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle p-2">
        <SearchField
          label={props.searchLabel}
          value={search}
          onChange={setSearch}
          inputRef={searchRef}
        />
        {props.filter}
        <button type="button" onClick={props.onClose} className={`${QUIET_BUTTON} ml-auto`}>
          Done
        </button>
      </div>
      {props.statusBar}

      {found.retry ? (
        <LoadError message="Could not load your items." onRetry={() => void found.retry?.()} />
      ) : choices.length === 0 ? (
        <p className="p-4 text-sm text-ink-secondary">
          {!isLoaded
            ? "Loading..."
            : typedText || props.isFiltered
              ? props.noMatchText
              : props.emptyText}
        </p>
      ) : (
        <div
          ref={rowFocus.containerRef}
          onFocusCapture={rowFocus.onFocusCapture}
          className="max-h-96 divide-y divide-border-subtle overflow-y-auto"
        >
          {choices.map((item) => (
            <ItemRow
              key={item.id}
              item={item}
              rowIndex={places.get(item.id)}
              onToggleDone={() => actions.toggleDone(item)}
              onOpen={() => props.onOpenItem(item.id)}
              badges={
                <ItemBadges
                  item={item}
                  closed={false}
                  todayKey={actions.todayKey}
                  labelById={props.labelById}
                  space={props.spaceOf?.(item)}
                  onOpenParent={props.onOpenItem}
                  blockerCount={activeBlockerCounts[item.id]}
                />
              }
            >
              {props.addButtons(item)}
            </ItemRow>
          ))}
          {found.remaining > 0 && (
            <div className="flex justify-center p-2">
              <button
                type="button"
                disabled={found.isLoadingMore}
                onClick={found.loadMore}
                className={QUIET_BUTTON}
              >
                Load more ({found.remaining} remaining)
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
