import type { Item } from "@b4work/contracts";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ListItemsParams } from "../../lib/api.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useItemPages } from "../../lib/useItemPages.ts";
import { useSettled } from "../../lib/useSettled.ts";
import { QUIET_BUTTON } from "../../ui/buttonStyles.ts";
import { CompleteButton } from "../../ui/CompleteButton.tsx";
import { DateField } from "../../ui/DateField.tsx";
import { QUIET_FIELD } from "../../ui/fieldStyles.ts";
import { ItemBadges } from "../../ui/ItemBadges.tsx";
import { LoadError } from "../../ui/LoadError.tsx";
import { SearchField } from "../../ui/SearchField.tsx";
import { type Dragged, isPlanned, NO_DAY } from "./BigCalendar.tsx";
import { type CalendarContext, spaceOf } from "./context.ts";

/**
 * Items to drag onto a day. The most urgent ones come first. Dropping one here takes its day away. It is
 * next to the table, or above it where there is less room. It stays in sight when the page scrolls.
 */
export function ItemsWithoutDay(props: {
  /** Which items there are to choose from. */
  params: ListItemsParams;
  /** What the server doesn't know, such as a change on its way. */
  isShown: (item: Item, activeBlockerCounts: Record<string, number>) => boolean;
  /** What to say when there are none. */
  noneToPlan: string;
  context: CalendarContext;
  onPlan: (item: Item, dateKey: string) => void;
  onClose: () => void;
}) {
  const { params, context } = props;
  const { setNodeRef, isOver, active } = useDroppable({ id: NO_DAY });
  const takesDay = isPlanned(active?.data.current as Dragged | undefined);

  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!window.matchMedia("(pointer: coarse)").matches) {
      searchRef.current?.focus({ preventScroll: true });
    }
  }, []);
  const typedText = search.trim();
  const settledText = useSettled(typedText);
  const found = useItemPages({
    queryKey: queryKeys.itemsWithoutDay(),
    params: {
      ...params,
      titleContains: (typedText && settledText) || params.titleContains,
      unscheduled: true,
      topLevelOnly: true,
      includeCompleted: false,
      urgentFirst: true,
    },
    enabled: true,
  });
  // While the answer to another search is on its way, the last one stays on screen
  const lastFound = useRef(found);
  if (found.isLoaded) lastFound.current = found;
  const { items, activeBlockerCounts, isLoaded } = lastFound.current;
  const shown = items.filter(
    (item) =>
      item.scheduledFor === null &&
      item.completedAt === null &&
      item.title.toLowerCase().includes(typedText.toLowerCase()) &&
      props.isShown(item, activeBlockerCounts),
  );

  return (
    <aside
      ref={setNodeRef}
      aria-label="Items without a day"
      className={`sticky top-0 z-10 order-first flex max-h-60 flex-col gap-2 rounded-lg border p-2 @min-[53rem]:order-none @min-[53rem]:max-h-(--table) @min-[53rem]:w-64 @min-[53rem]:shrink-0 ${
        takesDay
          ? isOver
            ? "border-accent bg-[color-mix(in_oklab,var(--color-accent)_15%,var(--color-surface-elevated))]"
            : "border-accent/60 border-dashed bg-surface-elevated"
          : "border-border-subtle bg-surface-elevated"
      }`}
    >
      <div className="flex items-center justify-between gap-2 pl-1">
        <h2 className="text-sm font-semibold text-ink-primary">Items without a day</h2>
        <button
          type="button"
          aria-label="Close the list"
          title="Close (P)"
          onClick={props.onClose}
          className="rounded p-1.5 text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <SearchField
        label="Search items without a day"
        value={search}
        onChange={setSearch}
        inputRef={searchRef}
        fill
      />
      {(takesDay || shown.length > 0) && (
        <p className="px-1 text-xs text-ink-secondary">
          {takesDay ? "Drop it here to take its day away." : "Drag an item onto a day."}
        </p>
      )}
      {found.retry ? (
        <LoadError message="Could not load your items." onRetry={() => void found.retry?.()} />
      ) : shown.length === 0 ? (
        <p className="p-1 text-xs text-ink-muted">
          {!isLoaded
            ? "Loading..."
            : typedText
              ? "No items without a day match this."
              : props.noneToPlan}
        </p>
      ) : (
        <ul className="-m-1 grid min-h-0 flex-1 grid-cols-2 gap-1.5 overflow-y-auto p-1 @min-[53rem]:grid-cols-1">
          {shown.map((item) => (
            <ItemToPlan
              key={item.id}
              item={item}
              blockerCount={activeBlockerCounts[item.id]}
              context={context}
              onPlan={props.onPlan}
            />
          ))}
          {found.remaining > 0 && (
            <li className="col-span-full flex justify-center">
              <button
                type="button"
                disabled={found.isLoadingMore}
                onClick={found.loadMore}
                className={QUIET_BUTTON}
              >
                Load more ({found.remaining} remaining)
              </button>
            </li>
          )}
        </ul>
      )}
    </aside>
  );
}

function ItemToPlan(props: {
  item: Item;
  blockerCount: number | undefined;
  context: CalendarContext;
  onPlan: (item: Item, dateKey: string) => void;
}) {
  const { item, context } = props;
  const { listeners, setNodeRef, isDragging } = useDraggable({
    id: `item:${item.id}`,
    data: { item } satisfies Dragged,
  });
  return (
    <li
      ref={setNodeRef}
      {...listeners}
      className={`group relative touch-manipulation rounded-md border border-border-subtle bg-surface-card p-2 hover:border-border-strong ${
        isDragging ? "opacity-40" : ""
      }`}
    >
      <div className="flex items-start gap-2">
        <span className="flex h-4 items-center">
          <CompleteButton
            small
            title={item.title}
            done={false}
            onToggle={() => context.actions.toggleDone(item)}
          />
        </span>
        <button
          type="button"
          aria-label={item.parentTitle ? `${item.title}, part of ${item.parentTitle}` : undefined}
          onClick={() => context.onOpenItem(item.id)}
          className="b4-bidi min-w-0 flex-1 text-left text-xs leading-4 break-words text-ink-primary focus-visible:outline-hidden after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-accent"
        >
          {item.title}
        </button>
      </div>
      <div className="mt-1.5 flex flex-wrap gap-1 empty:hidden">
        <ItemBadges
          item={item}
          closed={false}
          todayKey={context.todayKey}
          labelById={context.index.labelById}
          space={spaceOf(item, context)}
          blockerCount={props.blockerCount}
        />
      </div>
      {/* For everyone who can't drag it */}
      <div className="absolute right-1 bottom-1 z-10 w-28 rounded bg-surface-card opacity-0 focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:relative pointer-coarse:right-0 pointer-coarse:bottom-0 pointer-coarse:mt-1 pointer-coarse:opacity-100">
        <DateField
          aria-label={`Day for "${item.title}"`}
          value=""
          words="Pick a day"
          onCommit={(dateKey) => dateKey && props.onPlan(item, dateKey)}
          className={QUIET_FIELD}
        />
      </div>
    </li>
  );
}
