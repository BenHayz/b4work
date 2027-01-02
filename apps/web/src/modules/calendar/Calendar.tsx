import type { BootstrapPayload, Item, SpaceWithMeta } from "@b4work/contracts";
import { diffDateKeys, multiDaySpanOf, shiftDateKey } from "@b4work/contracts/date";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  CalendarCheck,
  CalendarSync,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Import,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { dayInWords, useTodayDateKey } from "../../lib/date.ts";
import { formatEffortToDo } from "../../lib/dayEffort.ts";
import { isItemPanelOpen } from "../../lib/itemPanel.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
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
import { matchesShortcut } from "../../lib/shortcuts.ts";
import { useItemActions } from "../../lib/useItemActions.ts";
import { readStored, useStoredState, writeStored } from "../../lib/useStoredState.ts";
import { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import { PRIMARY_BUTTON, QUIET_BUTTON } from "../../ui/buttonStyles.ts";
import { DateField } from "../../ui/DateField.tsx";
import { FIELD } from "../../ui/fieldStyles.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import { Menu } from "../../ui/Menu.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { usePopover } from "../../ui/usePopover.ts";
import { matchesFilters, toListParams } from "../board/spaceFilters.ts";
import type { SpaceFiltersController } from "../board/useSpaceFilters.ts";
import { ViewOptions } from "../board/ViewOptions.tsx";
import { BigCalendar } from "./BigCalendar.tsx";
import { CalendarAppDialog } from "./CalendarAppDialog.tsx";
import type { CalendarContext, Draft } from "./context.ts";
import { type Period, periodOf, type Range, stepTo } from "./days.ts";
import { type Entry, effortOfEntries, entriesByDay } from "./entries.ts";
import { ItemsWithoutDay } from "./ItemsWithoutDay.tsx";
import { SmallCalendar } from "./SmallCalendar.tsx";
import { addToCalendar, useCalendarItems } from "./useCalendarItems.ts";
import { useIsNarrow } from "./useIsNarrow.ts";
import { useShownDay } from "./useShownDay.ts";

const readRange = (stored: unknown): Range => (stored === "week" ? "week" : "month");

const EVERYWHERE = "all";
const NO_SPACE = "none";
const CALENDAR_SPACE_STORAGE_KEY = "b4work-calendar-space";

function resolvePlaceId(places: readonly SpaceWithMeta[], value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value === EVERYWHERE) return undefined;
  return places.find((each) => each.space.id === value || each.space.slug === value)?.space.id;
}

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
  /** Optional planned daily capacity in minutes, or null when unset. */
  dailyCapacityMinutes?: number | null;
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
  const { space: urlSpace } = useSearch({ strict: false }) as { space?: string };
  const [draft, setDraft] = useState<Draft | null>(null);
  const [isAppDialogOpen, setIsAppDialogOpen] = useState(false);
  const period = useMemo(() => periodOf(range, dateKey), [range, dateKey]);

  // A Space can have its calendar switched off
  const calendarMode =
    workspace.modules.find((m) => m.manifest.id === "calendar")?.globalMode ?? "enabled";
  const places = useMemo(() => spaces.filter((each) => isModuleOn(each, "calendar")), [spaces]);
  const disabledPlaceIds = useMemo(
    () =>
      new Set(spaces.filter((each) => !isModuleOn(each, "calendar")).map((each) => each.space.id)),
    [spaces],
  );
  const [placeId, setPlaceId] = useState<string>(() => {
    if (space) return space.space.id;
    return (
      resolvePlaceId(places, urlSpace) ??
      resolvePlaceId(places, readStored(CALENDAR_SPACE_STORAGE_KEY)) ??
      EVERYWHERE
    );
  });
  const lastWrittenUrlSpaceRef = useRef<string | undefined>(urlSpace);
  const prevUrlSpaceRef = useRef<string | undefined>(urlSpace);

  const picked = space ?? places.find((each) => each.space.id === placeId);

  // Sync URL ?space= into state & storage (on mount and external URL changes)
  useEffect(() => {
    if (space) return;
    if (urlSpace === prevUrlSpaceRef.current) {
      if (urlSpace) {
        const matched = resolvePlaceId(places, urlSpace);
        if (matched) writeStored(CALENDAR_SPACE_STORAGE_KEY, matched);
      }
      return;
    }
    prevUrlSpaceRef.current = urlSpace;
    if (urlSpace === lastWrittenUrlSpaceRef.current) return;
    lastWrittenUrlSpaceRef.current = urlSpace;
    if (!urlSpace) {
      setPlaceId(EVERYWHERE);
      writeStored(CALENDAR_SPACE_STORAGE_KEY, null);
      return;
    }
    const matched = resolvePlaceId(places, urlSpace);
    if (matched) {
      setPlaceId(matched);
      writeStored(CALENDAR_SPACE_STORAGE_KEY, matched);
    }
  }, [space, urlSpace, places]);

  // When returning to /calendar with a remembered Space, reflect it in the address too
  useEffect(() => {
    if (space || urlSpace || !picked) return;
    const slug = picked.space.slug;
    if (lastWrittenUrlSpaceRef.current === slug) return;
    lastWrittenUrlSpaceRef.current = slug;
    void navigate({
      to: ".",
      replace: true,
      search: (prev: Record<string, unknown>) => ({ ...prev, space: slug }),
    });
  }, [space, urlSpace, picked, navigate]);

  const handleSelectPlace = (nextValue: string) => {
    setPlaceId(nextValue);
    if (space) return;
    const nextPicked =
      nextValue === EVERYWHERE ? undefined : places.find((each) => each.space.id === nextValue);
    const nextSlug = nextPicked?.space.slug;
    writeStored(CALENDAR_SPACE_STORAGE_KEY, nextPicked ? nextPicked.space.id : null);
    lastWrittenUrlSpaceRef.current = nextSlug;
    void navigate({
      to: ".",
      replace: true,
      search: (prev: Record<string, unknown>) => {
        if (!nextSlug) {
          const { space: _removed, ...rest } = prev;
          return rest;
        }
        return { ...prev, space: nextSlug };
      },
    });
  };
  const shownSpaceId = picked ? picked.space.id : placeId === NO_SPACE ? null : undefined;
  const placeIds = useMemo(() => new Set(places.map((each) => each.space.id)), [places]);
  const shows = useCallback(
    (spaceId: string | null) => {
      if (shownSpaceId !== undefined) return spaceId === shownSpaceId;
      if (spaceId === null) return calendarMode === "enabled";
      if (calendarMode === "enabled") return !disabledPlaceIds.has(spaceId);
      return placeIds.has(spaceId);
    },
    [shownSpaceId, calendarMode, disabledPlaceIds, placeIds],
  );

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
  const statusGroupById = useMemo(
    () => new Map(spaces.flatMap(({ statuses }) => statuses).map(({ id, group }) => [id, group])),
    [spaces],
  );
  const filters = filtering?.filters;
  const activeCycleIds = useMemo(
    () =>
      filtering
        ? new Set(
            filtering.cycles
              .filter(({ cycle }) => cycle.status === "active")
              .map(({ cycle }) => cycle.id),
          )
        : undefined,
    [filtering],
  );
  const validCycleIds = useMemo(
    () => (filtering ? new Set(filtering.cycles.map(({ cycle }) => cycle.id)) : undefined),
    [filtering],
  );
  const isShown = (item: Item, activeBlockerCounts: Record<string, number>) =>
    item.archivedAt === null &&
    shows(item.spaceId) &&
    (filters
      ? matchesFilters(item, filters, {
          todayKey,
          statusGroupById,
          closedStatusIds,
          activeBlockerCounts,
          activeCycleIds,
          validCycleIds,
        })
      : !hidesDone || !isClosed(item));

  const found = useCalendarItems(shownSpaceId, period);
  const { activeBlockerCounts } = found;
  const cyclesEnabled = space
    ? isModuleOn(space, "cycles")
    : shownSpaceId !== null &&
      (workspace.modules.find((m) => m.manifest.id === "cycles")?.globalMode ?? "disabled") !==
        "disabled" &&
      (picked ? isModuleOn(picked, "cycles") : spaces.some((each) => isModuleOn(each, "cycles")));
  const cyclesPlace = shownSpaceId === undefined ? "all" : (shownSpaceId ?? "none");
  const cyclesQuery = useQuery({
    queryKey: queryKeys.calendarCycles(cyclesPlace),
    queryFn: () =>
      api.listAllCycles({
        spaceId: shownSpaceId ?? undefined,
        includeCompleted: true,
      }),
    enabled: cyclesEnabled,
    placeholderData: keepPreviousData,
  });
  const visibleCycles = useMemo(() => {
    if (!cyclesEnabled) return [];
    return (cyclesQuery.data?.cycles ?? []).filter(
      (cycle) =>
        shows(cycle.spaceId) && cycle.startDate <= period.to && cycle.endDate >= period.from,
    );
  }, [cyclesEnabled, cyclesQuery.data?.cycles, period.from, period.to, shows]);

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

  function move(entry: Entry, toDay: string, batchId?: string): void {
    const { item, kind, dateKey: fromDay } = entry;
    if (toDay === fromDay || kind === "coming") return;
    if (kind === "planned") {
      const span = multiDaySpanOf(item);
      if (span) {
        const dayOffset = entry.span ? entry.span.day - 1 : diffDateKeys(span.startDate, fromDay);
        const nextStart = shiftDateKey(toDay, -dayOffset);
        addToCalendar(queryClient, item);
        actions.change(
          item,
          { scheduledFor: nextStart },
          `Moved "${item.title}" to ${dayInWords(nextStart, todayKey)}`,
          "plan",
          batchId,
        );
        return;
      }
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
  useCalendarKeys([
    { keys: ["[", "PageUp"], run: () => step(-1), allowRepeat: true },
    { keys: ["]", "PageDown"], run: () => step(1), allowRepeat: true },
    { keys: ["T"], run: goToToday, allowRepeat: true },
    ...(isNarrow ? [] : [{ keys: ["P"], run: toggleList, allowRepeat: false }]),
  ]);

  const context: CalendarContext = {
    todayKey,
    actions,
    index,
    hidesSpaces: space !== undefined,
    hasDayPages: hasToday,
    canFocus: hasToday && !props.hasActiveFocus,
    dailyCapacityMinutes: props.dailyCapacityMinutes ?? null,
    adding: { draft, setDraft, entry: picked ?? null, filtering, read, shows },
    onOpenItem,
  };
  /** Where the items without a day come from. */
  const params = {
    ...(filters ? toListParams(filters, todayKey, closedStatusIds) : {}),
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
          onChange={(e) => handleSelectPlace(e.target.value)}
          className="max-w-48 rounded-md border border-border-subtle bg-surface-card px-2 py-1.5 text-xs text-ink-primary focus-visible:outline-hidden focus-visible:border-accent"
        >
          <option value={EVERYWHERE}>All Spaces</option>
          {places.map((each) => (
            <option key={each.space.id} value={each.space.id}>
              {each.space.name}
            </option>
          ))}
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
          dateKey={dateKey}
          todayKey={todayKey}
          isPartOfPage={space !== undefined}
          facts={
            found.isLoaded
              ? describe(days, period, { isNarrow, isFiltering: Boolean(filtering?.isFiltering) })
              : ""
          }
          onStep={step}
          onJump={(day) => goTo(() => day)}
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
          cycles={visibleCycles}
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
          cycles={visibleCycles}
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
  const effort = effortOfEntries(entries);
  const effortText = formatEffortToDo(effort).text;
  if (entries.length === 0) {
    if (page.isFiltering) return "Nothing here matches the filters.";
    return page.isNarrow
      ? "Nothing planned yet."
      : "Nothing planned yet. Click a day to add something.";
  }
  return [open + done > 0 && `${done} of ${open + done} done`, effortText]
    .filter(Boolean)
    .join(" · ");
}

const MONTH_INDEXES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] as const;

function PeriodHeading(props: {
  period: Period;
  dateKey: string;
  todayKey: string;
  /** The page has another name, so this is only the name of a part of it. */
  isPartOfPage: boolean;
  facts: string;
  onStep: (by: -1 | 1) => void;
  onJump: (dateKey: string) => void;
  /** Set when today is somewhere else. */
  onToday: (() => void) | undefined;
}) {
  const { period, dateKey, todayKey, isPartOfPage, onJump } = props;
  const Name = isPartOfPage ? "h2" : "h1";
  const { open, setOpen, rootRef, triggerRef, contentRef } = usePopover<HTMLDialogElement>();
  const shownYear = Number(dateKey.slice(0, 4)) || 2026;
  const shownMonth = Number(dateKey.slice(5, 7)) || 1;
  const todayYear = Number(todayKey.slice(0, 4)) || 2026;
  const todayMonth = Number(todayKey.slice(5, 7)) || 1;
  const [pickerYear, setPickerYear] = useState(shownYear);

  function toggleJump(): void {
    if (!open) setPickerYear(shownYear);
    setOpen(!open);
  }

  function pickMonth(monthIndex: number): void {
    const firstDay = `${pickerYear}-${String(monthIndex + 1).padStart(2, "0")}-01`;
    const target = periodOf("month", firstDay).has(todayKey) ? todayKey : firstDay;
    onJump(target);
    setOpen(false);
    triggerRef.current?.focus();
  }

  return (
    <div className={isPartOfPage ? "flex flex-wrap items-center gap-x-3" : ""}>
      <div ref={rootRef} className="relative -ml-1.5 flex items-center gap-0.5">
        <StepButton
          label={`Previous ${period.range}`}
          shortcut="[ or PgUp"
          onClick={() => props.onStep(-1)}
        >
          <ChevronLeft className="h-4 w-4" />
        </StepButton>
        <StepButton
          label={`Next ${period.range}`}
          shortcut="] or PgDn"
          onClick={() => props.onStep(1)}
        >
          <ChevronRight className="h-4 w-4" />
        </StepButton>
        <Name
          aria-live="polite"
          className={`ml-1 font-semibold text-ink-primary ${isPartOfPage ? "text-base" : "text-xl"}`}
        >
          <button
            ref={triggerRef}
            type="button"
            aria-expanded={open}
            aria-haspopup="dialog"
            title="Pick a month or day"
            onClick={toggleJump}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 focus-visible:outline-hidden hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent"
          >
            {period.name}
            <ChevronDown
              aria-hidden="true"
              className={`h-4 w-4 text-ink-muted transition-transform ${open ? "rotate-180" : ""}`}
            />
          </button>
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
        {open && (
          <dialog
            open
            ref={contentRef}
            aria-label="Jump to a month or day"
            className="absolute top-full left-14 z-40 m-0 mt-1.5 w-64 rounded-lg border border-border-strong bg-surface-elevated p-3 text-ink-primary shadow-xl"
          >
            <div className="mb-2 flex items-center justify-between">
              <button
                type="button"
                aria-label="Previous year"
                onClick={() => setPickerYear((y) => Math.max(1900, y - 1))}
                className="rounded p-1 text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="text-sm font-semibold tabular-nums text-ink-primary">
                {pickerYear}
              </span>
              <button
                type="button"
                aria-label="Next year"
                onClick={() => setPickerYear((y) => Math.min(2100, y + 1))}
                className="rounded p-1 text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
            <div className="grid grid-cols-3 gap-1">
              {MONTH_INDEXES.map((monthIndex) => {
                const date = new Date(pickerYear, monthIndex, 1);
                const shortLabel = date.toLocaleDateString(undefined, { month: "short" });
                const fullLabel = date.toLocaleDateString(undefined, {
                  month: "long",
                  year: "numeric",
                });
                const isSelected = pickerYear === shownYear && monthIndex + 1 === shownMonth;
                const isCurrentMonth = pickerYear === todayYear && monthIndex + 1 === todayMonth;
                return (
                  <button
                    key={monthIndex}
                    type="button"
                    title={fullLabel}
                    aria-pressed={isSelected}
                    onClick={() => pickMonth(monthIndex)}
                    className={`rounded-md px-2 py-1.5 text-xs font-medium focus-visible:outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-accent ${
                      isSelected
                        ? "bg-accent text-white forced-colors:border forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]"
                        : isCurrentMonth
                          ? "border border-accent/60 bg-accent/10 text-ink-primary hover:bg-accent/20 forced-colors:border-2 forced-colors:border-[Highlight]"
                          : "text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
                    }`}
                  >
                    {shortLabel}
                  </button>
                );
              })}
            </div>
            <div className="mt-3 space-y-1.5 border-t border-border-subtle pt-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-2xs font-medium text-ink-secondary">Go to a day</span>
                {props.onToday && (
                  <button
                    type="button"
                    onClick={() => {
                      props.onToday?.();
                      setOpen(false);
                      triggerRef.current?.focus();
                    }}
                    className="text-2xs text-link focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    Today
                  </button>
                )}
              </div>
              <DateField
                aria-label="Go to a day"
                value={dateKey}
                onCommit={(picked) => {
                  if (!picked) return;
                  onJump(picked);
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
                className={FIELD}
              />
            </div>
          </dialog>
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
      className="rounded p-1.5 text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
    >
      {props.children}
    </button>
  );
}

/** The keys of the calendar. They wait while someone writes, and behind a dialog or an open item. */
function useCalendarKeys(
  bindings: readonly { keys: readonly string[]; run: () => void; allowRepeat?: boolean }[],
): void {
  const latest = useRef(bindings);
  latest.current = bindings;
  useEffect(() => {
    const releaseGuard = acquireShortcutFieldGuard();
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return;
      const hit = latest.current.find((binding) =>
        binding.keys.some((shortcut) => matchesShortcut(e, shortcut)),
      );
      if (!hit || (e.repeat && !hit.allowRepeat)) return;
      if (isGChordActive() || isChordEventConsumed(e) || isFieldGoneSuppressed(e)) return;
      // The choice between a month and a week keeps the focus after a click, and has no use for them
      if (isTextEditableElement(e.target) || isModalOrDialogOpen() || isItemPanelOpen()) return;
      e.preventDefault();
      hit.run();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      releaseGuard();
    };
  }, []);
}
