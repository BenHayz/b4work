import type { BootstrapPayload, Item, WelcomeBackAction } from "@b4work/contracts";
import { appendSentence, formatBulkEndedRepeatNote } from "@b4work/contracts/recurrence";
import { countOf } from "@b4work/contracts/words";
import { Archive, CalendarCheck, Clock } from "lucide-react";
import { type ReactNode, type RefObject, useMemo } from "react";
import { api } from "../../lib/api.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { canSkip } from "../../lib/requests.ts";
import { useItemActions } from "../../lib/useItemActions.ts";
import { useListRowFocus } from "../../lib/useListRowFocus.ts";
import { useUndoableChange } from "../../lib/useUndoableChange.ts";
import { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { FirstRows } from "../../ui/FirstRows.tsx";
import { ItemBadges } from "../../ui/ItemBadges.tsx";
import { ItemMenu } from "../../ui/ItemMenu.tsx";
import { ItemRow } from "../../ui/ItemRow.tsx";
import { Menu } from "../../ui/Menu.tsx";
import { Section } from "../../ui/Section.tsx";
import { SnoozePopover } from "../../ui/SnoozePopover.tsx";

/** Overdue items fold into their own closed group once there are more than this many. */
const OVERDUE_FOLD_THRESHOLD = 5;

/** Items that wait for a decision: today, another day, or later. */
export function ItemsToPlan(props: {
  title: string;
  items: readonly Item[];
  /** True count across all matching items (may exceed `items.length` when sliced). */
  total?: number;
  /** Optional link to open the full view when only part of `total` is loaded. */
  allLink?: ReactNode;
  /** When set, keeps urgent & upcoming items visible at top and groups many overdue items cleanly. */
  overdueGroup?: { todayKey: string; overdueCount: number };
  blockerCounts?: Record<string, number>;
  bootstrap: BootstrapPayload;
  /** What can be done with all of them. */
  action?: ReactNode;
  /** Element to focus if the last item leaves and this section empties. */
  emptyFallbackRef?: RefObject<HTMLElement | null>;
  onOpenItem: (itemId: string) => void;
}) {
  const { items, total = items.length, allLink, overdueGroup, bootstrap } = props;
  const todayKey = useTodayDateKey();
  const actions = useItemActions();
  const { labelById, spaceById } = useWorkspaceIndex(bootstrap);
  const itemIds = useMemo(() => items.map((item) => item.id), [items]);
  const rowFocus = useListRowFocus({ itemIds, emptyFallbackRef: props.emptyFallbackRef });
  if (items.length === 0) return null;

  const effectiveTotal = Math.max(items.length, total);
  const headingCount =
    effectiveTotal > items.length ? `${items.length} of ${effectiveTotal}` : effectiveTotal;

  const renderRow = (item: Item) => {
    const entry = spaceById.get(item.spaceId ?? "");
    const isFollowUp =
      item.waitingOn === "other" && item.scheduledFor !== null && !/^ask again\b/i.test(item.title);
    return (
      <ItemRow
        key={item.id}
        item={item}
        titlePrefix={isFollowUp ? "Ask again:" : undefined}
        onToggleDone={() => actions.toggleDone(item)}
        onOpen={() => props.onOpenItem(item.id)}
        badges={
          <ItemBadges
            item={item}
            closed={false}
            todayKey={todayKey}
            labelById={labelById}
            space={entry?.space}
            onOpenParent={props.onOpenItem}
            blockerCount={props.blockerCounts?.[item.id]}
          />
        }
        menu={
          <ItemMenu
            item={item}
            actions={actions}
            canFocus={!bootstrap.activeFocusSession}
            statuses={entry?.statuses}
          />
        }
      >
        {item.scheduledFor !== todayKey && (
          <button
            type="button"
            data-row-action="today"
            aria-label={`Schedule "${item.title}" for today`}
            onClick={() => actions.scheduleToday(item)}
            className={SECONDARY_BUTTON}
          >
            <CalendarCheck className="h-3.5 w-3.5" />
            Today
          </button>
        )}
        <SnoozePopover
          todayKey={todayKey}
          itemTitle={item.title}
          withLabel
          onSelectDate={(dateKey) => actions.schedule(item, dateKey)}
          onSelectLater={() => actions.moveToLater(item)}
          onSkipOccurrence={canSkip(item, entry, todayKey) ? () => actions.skip(item) : undefined}
        />
      </ItemRow>
    );
  };

  if (overdueGroup) {
    const refToday = overdueGroup.todayKey;
    const frontItems: Item[] = [];
    const otherOverdue: Item[] = [];
    let urgentOverdueCount = 0;
    for (const item of items) {
      const dueKey = item.dueAt?.slice(0, 10) ?? "";
      const isOverdue = dueKey !== "" && dueKey < refToday;
      if (!isOverdue || item.priority === "urgent") {
        frontItems.push(item);
        if (isOverdue) urgentOverdueCount += 1;
      } else {
        otherOverdue.push(item);
      }
    }
    const nonUrgentOverdueTotal = Math.max(
      otherOverdue.length,
      overdueGroup.overdueCount - urgentOverdueCount,
    );
    if (nonUrgentOverdueTotal > OVERDUE_FOLD_THRESHOLD) {
      const overdueCut = nonUrgentOverdueTotal > otherOverdue.length;
      return (
        <Section title={props.title} count={headingCount} action={props.action}>
          <div
            ref={rowFocus.containerRef}
            onFocusCapture={rowFocus.onFocusCapture}
            className="space-y-3"
          >
            {frontItems.length > 0 && <FirstRows entries={frontItems}>{renderRow}</FirstRows>}
            <details className="rounded-lg border border-border-subtle bg-surface-card">
              <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-ink-secondary hover:text-ink-primary">
                {overdueCut
                  ? `${nonUrgentOverdueTotal} overdue (showing ${otherOverdue.length})`
                  : `${nonUrgentOverdueTotal} overdue`}
              </summary>
              <div className="divide-y divide-border-subtle border-t border-border-subtle">
                {otherOverdue.map(renderRow)}
                {overdueCut && allLink && (
                  <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                    <span className="text-ink-muted">
                      Showing {otherOverdue.length} of {nonUrgentOverdueTotal} overdue
                    </span>
                    {allLink}
                  </div>
                )}
              </div>
            </details>
          </div>
        </Section>
      );
    }
  }

  return (
    <Section title={props.title} count={headingCount} action={props.action}>
      <div ref={rowFocus.containerRef} onFocusCapture={rowFocus.onFocusCapture}>
        <FirstRows entries={items} total={effectiveTotal} allLink={allLink}>
          {renderRow}
        </FirstRows>
      </div>
    </Section>
  );
}

/** Sorts out everything from earlier days in one go. */
export function LeftoversMenu(props: { dateKey: string }) {
  const { dateKey } = props;
  const change = useUndoableChange();
  const clear = (
    action: WelcomeBackAction,
    describe: (items: string, res: { count: number; endedRepeatCount?: number }) => string,
  ) =>
    change.mutate({
      run: async (options) => {
        const res = await api.welcomeBackClear({ action, dateKey }, options);
        return describe(countOf(res.count, "item"), res);
      },
    });
  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        disabled={change.isPending}
        onClick={() => clear("keep_today", (items) => `Moved ${items} to today`)}
        className={QUIET_BUTTON}
      >
        Move all to today
      </button>
      <Menu
        label="More for everything from earlier"
        groups={[
          {
            entries: [
              {
                label: "Move all to Later",
                icon: Clock,
                disabled: change.isPending,
                onSelect: () => clear("park_later", (items) => `Moved ${items} to Later`),
              },
              {
                label: "Archive all",
                icon: Archive,
                disabled: change.isPending,
                onSelect: () =>
                  clear("drop_all", (items, res) =>
                    appendSentence(
                      `Archived ${items}`,
                      formatBulkEndedRepeatNote(res.endedRepeatCount, res.count),
                    ),
                  ),
              },
            ],
          },
        ]}
      />
    </div>
  );
}
