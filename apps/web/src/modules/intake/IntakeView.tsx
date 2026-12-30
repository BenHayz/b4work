import type { Item } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { Link } from "@tanstack/react-router";
import { Clock, Inbox, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ListItemsParams } from "../../lib/api.ts";
import { dayInWords, useTodayDateKey } from "../../lib/date.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { capturedFields } from "../../lib/quickCapture.ts";
import { itemActionKeys, useItemActions } from "../../lib/useItemActions.ts";
import { useItemPages } from "../../lib/useItemPages.ts";
import { useItemSelection } from "../../lib/useItemSelection.ts";
import { useLinkDrop } from "../../lib/useLinkDrop.ts";
import { useListKeyboardNav } from "../../lib/useListKeyboardNav.ts";
import { useListRowFocus } from "../../lib/useListRowFocus.ts";
import { placesInLongList } from "../../lib/useNearScreen.ts";
import { useStoredState } from "../../lib/useStoredState.ts";
import { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import { UniversalBulkBar } from "../../shell/UniversalBulkBar.tsx";
import { SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { CaptureForm } from "../../ui/CaptureForm.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { SelectToggle } from "../../ui/SelectToggle.tsx";
import type { ModuleRouteProps } from "../types.ts";
import { IntakeRow } from "./IntakeRow.tsx";

/** Nobody decided yet what to do with these (open, unscheduled items in the configured Inbox list). */
const UNDECIDED: ListItemsParams = { intake: true, includeCompleted: false };
const PUT_OFF: ListItemsParams = { waitingOn: "date", includeCompleted: false };

type Tab = "intake" | "later";

const LATER_SORTS = [
  { value: "oldest", label: "Longest first" },
  { value: "newest", label: "Newest first" },
] as const;
type LaterSort = (typeof LATER_SORTS)[number]["value"];

function readLaterSort(stored: unknown): LaterSort {
  return stored === "newest" ? "newest" : "oldest";
}

function putOffTimestamp(item: Item): string | null {
  if (item.waitingOn !== "date") return null;
  const raw = item.meta.waitingSince;
  return typeof raw === "string" && raw.trim() !== "" ? raw : null;
}

function compareIsoMoments(a: string, b: string): number {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) {
    return aMs < bMs ? -1 : 1;
  }
  return a.localeCompare(b);
}

export default function IntakeView(props: ModuleRouteProps) {
  const { bootstrap } = props;
  const todayKey = useTodayDateKey();
  const actions = useItemActions();
  const [tab, setTab] = useState<Tab>(() => (props.selectedView === "later" ? "later" : "intake"));
  const [laterSort, setLaterSort] = useStoredState("b4work-later-sort", readLaterSort);

  useEffect(() => {
    if (props.selectedView === "later") setTab("later");
    else if (props.selectedView === "intake") setTab("intake");
  }, [props.selectedView]);

  const intake = useItemPages({
    queryKey: queryKeys.intakeItems(),
    params: UNDECIDED,
    enabled: true,
  });
  const putOff = useItemPages({
    queryKey: queryKeys.waitingItems("date"),
    params: PUT_OFF,
    enabled: true,
  });
  const laterItems = useMemo(() => {
    const dir = laterSort === "oldest" ? 1 : -1;
    return putOff.items
      .map((item, idx) => ({ item, idx, since: putOffTimestamp(item) }))
      .sort((a, b) => {
        if (a.since !== null && b.since !== null) {
          const cmp = compareIsoMoments(a.since, b.since);
          if (cmp !== 0) return cmp * dir;
        } else if (a.since !== null) {
          return -1;
        } else if (b.since !== null) {
          return 1;
        }
        return a.idx - b.idx;
      })
      .map(({ item }) => item);
  }, [putOff.items, laterSort]);

  const items = tab === "intake" ? intake.items : laterItems;
  const sources = tab === "intake" ? [intake] : [putOff];
  const isLoaded = sources.every((source) => source.isLoaded);
  const failed = sources.filter((source) => source.retry);
  const unfinished = sources.filter((source) => source.remaining > 0);
  const retry = () => {
    for (const source of failed) void source.retry?.();
  };

  const index = useWorkspaceIndex(bootstrap);
  const todayEnabled = isModuleOn(bootstrap, "today");
  const canFocus = todayEnabled && !bootstrap.activeFocusSession;
  const globalAgentsMode = bootstrap.modules.find((m) => m.manifest.id === "agents")?.globalMode;

  const places = useMemo(() => placesInLongList(items), [items]);
  const selection = useItemSelection(items);
  const { focusedId } = useListKeyboardNav({
    items,
    onOpen: (item) => props.onOpenItem(item.id),
    onToggleSelect: (item, shiftKey) => selection.toggleItem(item.id, shiftKey),
    ...itemActionKeys(actions),
    ...(todayEnabled ? {} : { onScheduleToday: undefined, onScheduleTomorrow: undefined }),
    ...(canFocus ? {} : { onStartFocus: undefined }),
  });

  const captureInputRef = useRef<HTMLInputElement | null>(null);
  const itemIds = useMemo(() => items.map((item) => item.id), [items]);
  const rowFocus = useListRowFocus({
    itemIds,
    emptyFallbackRef: captureInputRef,
    resetKey: tab,
  });

  const inboxTarget = useMemo(() => {
    if (!bootstrap.inboxListId) return null;
    for (const entry of bootstrap.spaces) {
      const list = (entry.lists ?? []).find((l) => l.id === bootstrap.inboxListId);
      if (list) return { space: entry.space, list };
    }
    return null;
  }, [bootstrap.inboxListId, bootstrap.spaces]);

  /** With another list/Space or a day, a new item is on another page. */
  function describeOtherPlace(item: Item): string | null {
    if (item.scheduledFor) return `for ${dayInWords(item.scheduledFor, todayKey)}`;
    if (bootstrap.inboxListId && item.listId === bootstrap.inboxListId) return null;
    const space = index.spaceById.get(item.spaceId)?.space;
    if (space) return `to ${space.name}`;
    return null;
  }

  const linkDrop = useLinkDrop({
    spaceId: null,
    placeLabel: "to Intake",
    onOpenItem: props.onOpenItem,
  });

  function showTab(next: Tab): void {
    if (next !== tab) selection.clearSelection();
    setTab(next);
  }

  return (
    <div
      {...linkDrop.dropProps}
      className={`mx-auto max-w-3xl space-y-5 ${selection.selectedCount > 0 ? "pb-28" : ""} ${
        linkDrop.isDraggingLink
          ? "rounded-xl ring-2 ring-accent/60 ring-offset-4 ring-offset-surface-base"
          : ""
      }`}
    >
      {linkDrop.isDraggingLink && (
        <div
          role="status"
          className="rounded-lg border border-accent/50 bg-accent/10 px-3.5 py-2 text-xs font-medium text-ink-primary"
        >
          Drop link to add to Intake
        </div>
      )}
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-ink-primary">Intake &amp; Later</h1>
          <p className="mt-1 text-sm text-ink-secondary">
            {tab === "intake" ? (
              inboxTarget ? (
                <>
                  Items in{" "}
                  <Link
                    to="/s/$slug/l/$listSlug"
                    params={{ slug: inboxTarget.space.slug, listSlug: inboxTarget.list.slug }}
                    className="font-medium text-ink-primary underline decoration-border-strong underline-offset-2 hover:text-accent"
                  >
                    {inboxTarget.space.name} / {inboxTarget.list.name}
                  </Link>{" "}
                  wait here until you give them a day or move them.{" "}
                  <Link
                    to="/settings/general"
                    className="text-link underline decoration-border-strong underline-offset-2"
                  >
                    Change list
                  </Link>
                </>
              ) : (
                "New items wait here until you give them a day or move them to another list."
              )
            ) : (
              "Items you put off for later."
            )}
          </p>
        </div>
        <fieldset
          aria-label="Intake view"
          className="flex rounded-md border border-border-subtle bg-surface-elevated p-0.5 text-xs"
        >
          <TabButton icon={Inbox} pressed={tab === "intake"} onClick={() => showTab("intake")}>
            Intake ({intake.total})
          </TabButton>
          <TabButton icon={Clock} pressed={tab === "later"} onClick={() => showTab("later")}>
            Later ({putOff.total})
          </TabButton>
        </fieldset>
      </header>

      <CaptureForm
        bootstrap={bootstrap}
        label="Add something to Intake"
        placeholder="Write down a task or a thought… (try #space, !high, tomorrow or due:fri)"
        submitLabel="Add"
        inputRef={captureInputRef}
        toItem={(parsed) => ({ ...capturedFields(parsed), spaceId: parsed.spaceId ?? null })}
        describeOtherPlace={describeOtherPlace}
      />

      <section
        aria-label={tab === "intake" ? "Intake" : "Later"}
        className="rounded-lg border border-border-subtle bg-surface-elevated"
      >
        {!isLoaded || items.length === 0 ? (
          <p className="p-6 text-sm text-ink-secondary">
            {isLoaded ? (
              tab === "intake" ? (
                "Nothing here. All your items have a place."
              ) : (
                "You have put nothing off."
              )
            ) : failed.length > 0 ? (
              <>
                Could not load these items.{" "}
                <button type="button" onClick={retry} className="text-link underline">
                  Try again
                </button>
              </>
            ) : (
              "Loading items..."
            )}
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle py-1.5 pr-2 pl-3 text-xs text-ink-muted">
              <span>{countOf(items.length, "item")}</span>
              <div className="flex items-center gap-2">
                {tab === "later" && (
                  <SegmentedControl
                    label="Sort Later"
                    value={laterSort}
                    options={LATER_SORTS}
                    onChange={setLaterSort}
                  />
                )}
                <SelectToggle selection={selection} />
              </div>
            </div>
            <div
              ref={rowFocus.containerRef}
              onFocusCapture={rowFocus.onFocusCapture}
              className="divide-y divide-border-subtle"
            >
              {items.map((item) => (
                <IntakeRow
                  key={item.id}
                  item={item}
                  rowIndex={places.get(item.id)}
                  bootstrap={bootstrap}
                  index={index}
                  actions={actions}
                  inLater={tab === "later"}
                  focused={focusedId === item.id}
                  selection={selection}
                  onOpenItem={props.onOpenItem}
                />
              ))}
            </div>
            {(failed.length > 0 || unfinished.length > 0) && (
              <div className="flex justify-center border-t border-border-subtle p-3">
                {failed.length > 0 ? (
                  <button type="button" onClick={retry} className={SECONDARY_BUTTON}>
                    Could not load more. Try again
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={sources.some((source) => source.isLoadingMore)}
                    onClick={() => {
                      for (const source of unfinished) source.loadMore();
                    }}
                    className={SECONDARY_BUTTON}
                  >
                    Load more ({unfinished.reduce((sum, source) => sum + source.remaining, 0)}{" "}
                    remaining)
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </section>

      <UniversalBulkBar
        selectedItems={selection.selectedItems}
        selectableCount={selection.selectableCount}
        spaces={bootstrap.spaces}
        labels={bootstrap.labels}
        agentsEnabled={globalAgentsMode !== undefined && globalAgentsMode !== "disabled"}
        globalAgentsMode={globalAgentsMode}
        todayEnabled={todayEnabled}
        onSelectAll={selection.toggleAllVisible}
        onClear={selection.clearSelection}
      />
    </div>
  );
}

function TabButton(props: {
  icon: LucideIcon;
  pressed: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={props.pressed}
      onClick={props.onClick}
      className="inline-flex items-center gap-1.5 rounded px-2.5 py-1 font-medium text-ink-secondary focus-visible:outline-hidden hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent aria-pressed:bg-accent aria-pressed:text-white forced-colors:aria-pressed:border forced-colors:aria-pressed:border-[Highlight] forced-colors:aria-pressed:bg-[Highlight] forced-colors:aria-pressed:text-[HighlightText]"
    >
      <props.icon className="h-3.5 w-3.5" />
      {props.children}
    </button>
  );
}
