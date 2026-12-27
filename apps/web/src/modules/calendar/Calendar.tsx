import type { BootstrapPayload, Item, SpaceWithMeta } from "@b4work/contracts";
import { formatDuration } from "@b4work/contracts/date";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  CalendarCheck,
  CalendarSync,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Import,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { dayInWords, useTodayDateKey } from "../../lib/date.ts";
import { isItemPanelOpen } from "../../lib/itemPanel.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { useQuickCapture } from "../../lib/quickCapture.ts";
import { canSkip } from "../../lib/requests.ts";
import {
  acquireShortcutFieldGuard,
  isChordEventConsumed,
  isFieldGoneSuppressed,
  isGChordActive,
  isModalOrDialogOpen,
  isTextEditableElement,
} from "../../lib/shortcutState.ts";
import { useItemActions } from "../../lib/useItemActions.ts";
import { useStoredState } from "../../lib/useStoredState.ts";
import { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import { Menu } from "../../ui/Menu.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { PRIMARY_BUTTON, QUIET_BUTTON } from "../../ui/buttonStyles.ts";
import { ViewOptions } from "../board/ViewOptions.tsx";
import { matchesFilters, toListParams } from "../board/spaceFilters.ts";
import type { SpaceFiltersController } from "../board/useSpaceFilters.ts";
import { BigCalendar } from "./BigCalendar.tsx";
import { CalendarAppDialog } from "./CalendarAppDialog.tsx";
import { ItemsWithoutDay } from "./ItemsWithoutDay.tsx";
import { SmallCalendar } from "./SmallCalendar.tsx";
import type { CalendarContext, Draft } from "./context.ts";
import { type Period, type Range, periodOf, stepTo } from "./days.ts";
import { type Entry, entriesByDay, minutesToDo } from "./entries.ts";
import { addToCalendar, useCalendarItems } from "./useCalendarItems.ts";
import { useIsNarrow } from "./useIsNarrow.ts";
import { useShownDay } from "./useShownDay.ts";

const readRange = (stored: unknown): Range => (stored === "week" ? "week" : "month");

const EVERYWHERE = "all";
const NO_SPACE = "none";

/** What the rest of the page needs above and below the table, in pixels. */
const AROUND = { page: 168, space: 292 };

/** What is planned and due, by day: on a page of its own for all Spaces, and on the page of one. */
export function Calendar(props: {
  workspace: Pick<BootstrapPayload, "modules" | "spaces" | "labels">;
  /** Set on the page of a Space, which has its own name, filters, and a place for the controls. */
  space?: SpaceWithMeta;
  filtering?: SpaceFiltersController;
  optionsSlot?: HTMLElement | null;
  /** Whether each day has a page of its own, with a timer. */
  hasToday: boolean;
  /** Whether that timer is running. */
  hasActiveFocus: boolean;
  onOpenItem: (itemId: string) => void;
}) {
  const { workspace, space, filtering, hasToday, onOpenItem } = props;
  const { spaces, labels } = workspace;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const todayKey = useTodayDateKey();
  const actions = useItemActions();
  const index = useWorkspaceIndex({ spaces, labels });
  const read = useQuickCapture(workspace);
  const [rootRef, isNarrow] = useIsNarrow();
  const [dateKey, goTo] = useShownDay(todayKey);
  const [range, setRange] = useStoredState("b4work-calendar-range", readRange);
  const [hidesDone, setHidesDone] = useStoredState("b4work-calendar-hide-done", Boolean);
  const [hidesRepeats, setHidesRepeats] = useStoredState("b4work-calendar-hide-repeats", Boolean);
  const [isListOpen, setIsListOpen] = useStoredState("b4work-calendar-list", Boolean);
  const [placeId, setPlaceId] = useState(EVERYWHERE);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [isAppDialogOpen, setIsAppDialogOpen] = useState(false);
  const period = useMemo(() => periodOf(range, dateKey), [range, dateKey]);

  // A Space can have its calendar switched off
  const places = useMemo(() => spaces.filter((each) => isModuleOn(each, "calendar")), [spaces]);
  const picked = space ?? places.find((each) => each.space.id === placeId);
  const shownSpaceId = picked ? picked.space.id : placeId === NO_SPACE ? null : undefined;
  const placeIds = useMemo(() => new Set(places.map((each) => each.space.id)), [places]);
  const shows = (spaceId: string | null) =>
    shownSpaceId === undefined
      ? spaceId === null || placeIds.has(spaceId)
      : spaceId === shownSpaceId;

  const { canceledStatusIds, spaceById } = index;
  const isClosed = (item: Item) =>
    item.completedAt !== null || canceledStatusIds.has(item.statusId ?? "");
  const closedStatusIds = useMemo(
    () =>
      new Set(
        spaces
          .flatMap(({ statuses }) => statuses)
          .filter(({ group }) => group === "done" || group === "canceled")
          .map(({ id }) => id),
      ),
    [spaces],
  );
  const filters = filtering?.filters;
  const isShown = (item: Item, activeBlockerCounts: Record<string, number>) =>
    item.archivedAt === null &&
    shows(item.spaceId) &&
    (filters
      ? matchesFilters(item, filters, { todayKey, closedStatusIds, activeBlockerCounts })
      : !hidesDone || !isClosed(item));

  const found = useCalendarItems(shownSpaceId, period);
  const { activeBlockerCounts } = found;
  const days = entriesByDay({
    items: found.items.filter((item) => isShown(item, activeBlockerCounts)),
    repeating: hidesRepeats
      ? []
      : found.repeating.filter(
          (item) =>
            isShown(item, activeBlockerCounts) && canSkip(item, spaceById.get(item.spaceId ?? "")),
        ),
    time: { from: period.from, to: period.to, todayKey },
    isClosed,
  });

  function plan(item: Item, toDay: string, batchId?: string): void {
    addToCalendar(queryClient, item);
    actions.schedule(item, toDay, { topic: "plan", batchId });
  }

  function move({ item, kind, dateKey: fromDay }: Entry, toDay: string, batchId?: string): void {
    if (toDay === fromDay || kind === "coming") return;
    if (kind === "planned") {
      // The item can still have its old day after two quick steps, and then nothing would happen
      plan({ ...item, scheduledFor: fromDay }, toDay, batchId);
      return;
    }
    actions.change(
      item,
      { dueAt: `${toDay}T23:59:59.000Z` },
      `Moved the due date of "${item.title}" to ${dayInWords(toDay, todayKey)}`,
      "plan",
      batchId,
    );
  }

  const step = (by: -1 | 1) => goTo((day) => stepTo(range, day, by, todayKey));
  const goToToday = () => goTo(() => todayKey);
  const toggleList = () => setIsListOpen(!isListOpen);
  useCalendarKeys({
    "[": () => step(-1),
    "]": () => step(1),
    t: goToToday,
    p: isNarrow ? undefined : toggleList,
  });

  const context: CalendarContext = {
    todayKey,
    actions,
    index,
    hidesSpaces: space !== undefined,
    hasDayPages: hasToday,
    canFocus: hasToday && !props.hasActiveFocus,
    adding: { draft, setDraft, entry: picked ?? null, filtering, read, shows },
    onOpenItem,
  };
  /** Where the items without a day come from. */
  const params = {
    ...(filters ? toListParams(filters, todayKey) : {}),
    spaceId: shownSpaceId,
  };

  const noneToPlan = filtering?.isFiltering
    ? "No items without a day match the filters."
    : "All your items have a day already.";

  const isAtToday = period.has(todayKey) && (!isNarrow || dateKey === todayKey);
  const controls = (
    <>
      {!space && places.length > 0 && (
        <select
          aria-label="Show items from"
          value={shownSpaceId === null ? NO_SPACE : (shownSpaceId ?? EVERYWHERE)}
          onChange={(e) => setPlaceId(e.target.value)}
          className="max-w-48 rounded-md border border-border-subtle bg-surface-card px-2 py-1.5 text-xs text-ink-primary outline-hidden focus-visible:border-accent"
        >
          <option value={EVERYWHERE}>All Spaces</option>
          {places.map((each) => (
            <option key={each.space.id} value={each.space.id}>
              {each.space.name}
            </option>
          ))}
          <option value={NO_SPACE}>No Space</option>
        </select>
      )}
      <SegmentedControl
        label="Show a"
        value={range}
        options={[
          { value: "month", label: "Month" },
          { value: "week", label: "Week" },
        ]}
        onChange={setRange}
      />
      {!isNarrow && (
        <button
          type="button"
          aria-expanded={isListOpen}
          title="Drag items onto a day (P)"
          onClick={toggleList}
          className={PRIMARY_BUTTON}
        >
          <CalendarCheck className="h-3.5 w-3.5" />
          Plan items
        </button>
      )}
      <Menu
        label="More for the calendar"
        groups={[
          {
            entries: [
              // On the page of a Space, this is one of the filters
              ...(filtering
                ? []
                : [
                    {
                      label: hidesDone ? "Show completed items" : "Hide completed items",
                      icon: hidesDone ? Eye : EyeOff,
                      onSelect: () => setHidesDone(!hidesDone),
                    },
                  ]),
              {
                label: hidesRepeats ? "Show repeats to come" : "Hide repeats to come",
                icon: hidesRepeats ? Eye : EyeOff,
                onSelect: () => setHidesRepeats(!hidesRepeats),
              },
            ],
          },
          {
            entries: [
              {
                label: "Show in a calendar app...",
                icon: CalendarSync,
                onSelect: () => setIsAppDialogOpen(true),
              },
              {
                label: "Import events...",
                icon: Import,
                onSelect: () =>
                  void navigate({ to: "/settings/$section", params: { section: "data" } }),
              },
            ],
          },
        ]}
      />
    </>
  );

  return (
    <div ref={rootRef} className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <PeriodHeading
          period={period}
          isPartOfPage={space !== undefined}
          facts={
            found.isLoaded
              ? describe(days, period, { isNarrow, isFiltering: Boolean(filtering?.isFiltering) })
              : ""
          }
          onStep={step}
          onToday={isAtToday ? undefined : goToToday}
        />
        {space ? (
          <ViewOptions slot={props.optionsSlot}>{controls}</ViewOptions>
        ) : (
          <div className="flex flex-wrap items-center gap-2">{controls}</div>
        )}
      </header>

      {found.retry && (
        <LoadError message="Could not load everything on the calendar." onRetry={found.retry} />
      )}

      {isNarrow ? (
        <SmallCalendar
          period={period}
          dateKey={dateKey}
          onShowDay={(day) => goTo(() => day)}
          days={days}
          context={context}
          activeBlockerCounts={activeBlockerCounts}
          params={params}
          isShown={isShown}
          noneToPlan={noneToPlan}
          onPlan={plan}
        />
      ) : (
        <BigCalendar
          period={period}
          days={days}
          context={context}
          around={space ? AROUND.space : AROUND.page}
          onMove={move}
          onPlan={plan}
          onLeave={(day) => goTo(() => day)}
          list={
            isListOpen && (
              <ItemsWithoutDay
                params={params}
                isShown={isShown}
                noneToPlan={noneToPlan}
                context={context}
                onPlan={plan}
                onClose={toggleList}
              />
            )
          }
        />
      )}

      {isAppDialogOpen && (
        <CalendarAppDialog
          place={
            picked
              ? { spaceId: picked.space.id, name: picked.space.name, slug: picked.space.slug }
              : shownSpaceId === null
                ? { spaceId: null, name: "items in no Space" }
                : undefined
          }
          onClose={() => setIsAppDialogOpen(false)}
        />
      )}
    </div>
  );
}

/** How a month or week is going. */
function describe(
  days: ReadonlyMap<string, readonly Entry[]>,
  period: Period,
  page: { isNarrow: boolean; isFiltering: boolean },
): string {
  const entries = [...days].flatMap(([dateKey, onDay]) => (period.has(dateKey) ? onDay : []));
  const placed = entries.filter(({ kind }) => kind !== "coming");
  // One that is planned on one day and due on another is still one
  const count = (which: (entry: Entry) => boolean) =>
    new Set(placed.filter(which).map(({ item }) => item.id)).size;
  const done = count(({ item }) => item.completedAt !== null);
  const open = count(({ isClosed }) => !isClosed);
  const minutes = minutesToDo(entries);
  if (entries.length === 0) {
    if (page.isFiltering) return "Nothing here matches the filters.";
    return page.isNarrow
      ? "Nothing planned yet."
      : "Nothing planned yet. Click a day to add something.";
  }
  return [
    open + done > 0 && `${done} of ${open + done} done`,
    minutes > 0 && `~${formatDuration(minutes)} to do`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function PeriodHeading(props: {
  period: Period;
  /** The page has another name, so this is only the name of a part of it. */
  isPartOfPage: boolean;
  facts: string;
  onStep: (by: -1 | 1) => void;
  /** Set when today is somewhere else. */
  onToday: (() => void) | undefined;
}) {
  const { period, isPartOfPage } = props;
  const Name = isPartOfPage ? "h2" : "h1";
  return (
    <div className={isPartOfPage ? "flex flex-wrap items-center gap-x-3" : ""}>
      <div className="-ml-1.5 flex items-center gap-0.5">
        <StepButton
          label={`Previous ${period.range}`}
          shortcut="["
          onClick={() => props.onStep(-1)}
        >
          <ChevronLeft className="h-4 w-4" />
        </StepButton>
        <StepButton label={`Next ${period.range}`} shortcut="]" onClick={() => props.onStep(1)}>
          <ChevronRight className="h-4 w-4" />
        </StepButton>
        <Name
          aria-live="polite"
          className={`ml-1.5 font-semibold text-ink-primary ${isPartOfPage ? "text-base" : "text-xl"}`}
        >
          {period.name}
        </Name>
        {props.onToday && (
          <button
            type="button"
            title="Back to today (T)"
            onClick={props.onToday}
            className={`${QUIET_BUTTON} ml-1`}
          >
            Back to today
          </button>
        )}
      </div>
      {/* Keeps its place until the numbers are there */}
      <p className={`text-sm text-ink-secondary ${isPartOfPage ? "" : "mt-1 min-h-5"}`}>
        {props.facts}
      </p>
    </div>
  );
}

function StepButton(props: {
  label: string;
  shortcut: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={props.label}
      title={`${props.label} (${props.shortcut})`}
      onClick={props.onClick}
      className="rounded p-1.5 text-ink-secondary outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
    >
      {props.children}
    </button>
  );
}

/** The keys of the calendar. They wait while someone writes, and behind a dialog or an open item. */
function useCalendarKeys(keys: Record<string, (() => void) | undefined>): void {
  const latest = useRef(keys);
  latest.current = keys;
  useEffect(() => {
    const releaseGuard = acquireShortcutFieldGuard();
    function onKeyDown(e: KeyboardEvent) {
      const run = latest.current[e.key.toLowerCase()];
      if (!run || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.repeat && e.key.toLowerCase() === "p") return;
      if (isGChordActive() || isChordEventConsumed(e) || isFieldGoneSuppressed(e)) return;
      // The choice between a month and a week keeps the focus after a click, and has no use for them
      if (isTextEditableElement(e.target) || isModalOrDialogOpen() || isItemPanelOpen()) return;
      e.preventDefault();
      run();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      releaseGuard();
    };
  }, []);
}
