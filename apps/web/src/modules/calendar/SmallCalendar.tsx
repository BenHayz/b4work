import type { BootstrapActiveCycle, Item } from "@b4work/contracts";
import { formatDateRange, formatMultiDayTitle } from "@b4work/contracts/date";
import { capitalize, countOf } from "@b4work/contracts/words";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, ChevronRight, Flag, Plus, Repeat } from "lucide-react";
import { useState } from "react";
import type { ListItemsParams } from "../../lib/api.ts";
import { dayInWords, formatHumanDateKey } from "../../lib/date.ts";
import { formatEffortToDo, isOverCapacity } from "../../lib/dayEffort.ts";
import { startTimeOf, timeInWords, timeOfDay } from "../../lib/timeOfDay.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { Badge, ItemBadges } from "../../ui/ItemBadges.tsx";
import { ItemMenu } from "../../ui/ItemMenu.tsx";
import { ItemPicker } from "../../ui/ItemPicker.tsx";
import { ItemRow } from "../../ui/ItemRow.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { AddOnDay } from "./AddOnDay.tsx";
import type { ProjectTargetMilestone } from "./BigCalendar.tsx";
import { type CalendarContext, spaceOf } from "./context.ts";
import type { Period } from "./days.ts";
import { type Entry, effortOfEntries } from "./entries.ts";

/** What each day of the small calendar needs. */
interface DayProps {
  days: ReadonlyMap<string, Entry[]>;
  cycles?: readonly BootstrapActiveCycle[];
  projectTargets?: ReadonlyMap<string, readonly ProjectTargetMilestone[]>;
  context: CalendarContext;
  activeBlockerCounts: Record<string, number>;
  /** Items without a day, to pick from. */
  params: ListItemsParams;
  isShown: (item: Item, activeBlockerCounts: Record<string, number>) => boolean;
  /** What to say when there are none. */
  noneToPlan: string;
  onPlan: (item: Item, dateKey: string) => void;
}

/**
 * The calendar where there is no room for a table, such as on a phone: a small month to tap on with
 * the items of that day below it, or the days of a week one after the other.
 */
export function SmallCalendar(
  props: DayProps & {
    period: Period;
    dateKey: string;
    onShowDay: (dateKey: string) => void;
  },
) {
  const { period, dateKey, onShowDay, ...day } = props;
  if (period.range === "week") {
    return (
      <div className="space-y-5">
        {period.weeks.flat().map((each) => (
          <DayList key={each} dateKey={each} {...day} />
        ))}
      </div>
    );
  }
  return (
    <div className="space-y-5">
      <SmallMonth
        period={period}
        days={day.days}
        projectTargets={day.projectTargets}
        context={day.context}
        shownDay={dateKey}
        onShowDay={onShowDay}
      />
      <DayList key={dateKey} dateKey={dateKey} {...day} />
    </div>
  );
}

/** More dots than this say nothing new. */
const MOST_DOTS = 4;

function SmallMonth(props: {
  period: Period;
  days: ReadonlyMap<string, Entry[]>;
  projectTargets?: ReadonlyMap<string, readonly ProjectTargetMilestone[]>;
  context: CalendarContext;
  shownDay: string;
  onShowDay: (dateKey: string) => void;
}) {
  const { period, days, projectTargets, context, shownDay } = props;
  return (
    <div className="rounded-lg border border-border-subtle bg-surface-elevated">
      <table aria-label={period.name} className="w-full table-fixed">
        <thead>
          <tr>
            {period.weeks[0]?.map((dateKey) => (
              <th
                key={dateKey}
                scope="col"
                className="min-h-8 py-1 text-xs font-medium text-ink-muted"
              >
                {new Date(`${dateKey}T12:00`).toLocaleDateString(undefined, { weekday: "short" })}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {period.weeks.map((week) => (
            <tr key={week[0]}>
              {week.map((dateKey) => {
                const entries = days.get(dateKey) ?? [];
                const dayTargets = projectTargets?.get(dateKey) ?? [];
                const open = entries.filter(({ isClosed }) => !isClosed);
                const isShown = dateKey === shownDay;
                const isToday = dateKey === context.todayKey;
                const day = capitalize(dayInWords(dateKey, context.todayKey));
                const capacity = context.dailyCapacityMinutes;
                const minutes = capacity ? effortOfEntries(entries).minutes : 0;
                const over = isOverCapacity(minutes, capacity);
                const fill =
                  capacity && minutes > 0
                    ? Math.min(100, Math.round((minutes / capacity) * 100))
                    : 0;
                const ariaParts = [
                  day,
                  entries.length > 0 && countOf(entries.length, "item"),
                  dayTargets.length > 0 && countOf(dayTargets.length, "project target"),
                ].filter(Boolean);
                return (
                  <td key={dateKey} className="p-0.5">
                    <button
                      type="button"
                      aria-pressed={isShown}
                      aria-current={isToday ? "date" : undefined}
                      aria-label={ariaParts.join(", ")}
                      onClick={() => props.onShowDay(dateKey)}
                      className={`flex min-h-11 w-full flex-col items-center gap-0.5 rounded-md py-1 text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent ${
                        isShown
                          ? "bg-accent/20 forced-colors:border forced-colors:border-[Highlight]"
                          : "hover:bg-surface-hover"
                      }`}
                    >
                      <span
                        className={`flex min-h-6 min-w-6 items-center justify-center rounded-full ${
                          isToday
                            ? "bg-accent font-medium text-white forced-colors:border-2 forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:font-bold forced-colors:text-[HighlightText]"
                            : period.has(dateKey)
                              ? "text-ink-primary"
                              : "text-ink-muted"
                        }`}
                      >
                        {Number(dateKey.slice(8))}
                      </span>
                      {capacity && minutes > 0 ? (
                        <span
                          aria-hidden="true"
                          className="h-1 w-7 overflow-hidden rounded-full bg-border-subtle/80"
                        >
                          <span
                            style={{ width: `${fill}%` }}
                            className={`block h-full rounded-full ${over ? "bg-warning" : "bg-accent/70"}`}
                          />
                        </span>
                      ) : (
                        <span aria-hidden="true" className="flex gap-0.5">
                          {dayTargets.slice(0, MOST_DOTS).map((target) => (
                            <span
                              key={target.spaceId}
                              className="h-1.5 w-1.5 rounded-full"
                              style={{ backgroundColor: target.spaceColor }}
                            />
                          ))}
                          {(open.length > 0 ? open : entries.slice(0, 1))
                            .slice(0, Math.max(0, MOST_DOTS - dayTargets.length))
                            .map((entry) => (
                              <span
                                key={entry.key}
                                className="h-1.5 w-1.5 rounded-full bg-ink-muted"
                                style={
                                  entry.isClosed
                                    ? { opacity: 0.4 }
                                    : { backgroundColor: spaceOf(entry.item, context)?.color }
                                }
                              />
                            ))}
                        </span>
                      )}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The items of one day as a list, and two ways to add more. */
function DayList(props: DayProps & { dateKey: string }) {
  const { dateKey, context } = props;
  const { todayKey, adding } = context;
  const entries = props.days.get(dateKey) ?? [];
  const [isPicking, setIsPicking] = useState(false);
  const day = dayInWords(dateKey, todayKey);
  const name = capitalize(day);
  const date = formatHumanDateKey(dateKey);
  const effort = effortOfEntries(entries);
  const effortDisplay = formatEffortToDo(effort, context.dailyCapacityMinutes);
  const dayCycles = (props.cycles ?? []).filter(
    (c) => c.startDate <= dateKey && c.endDate >= dateKey,
  );
  const dayTargets = props.projectTargets?.get(dateKey) ?? [];
  const isAdding = adding.draft?.dateKey === dateKey;

  return (
    <section aria-label={name} data-date-key={dateKey} className="space-y-2">
      <div className="flex items-center gap-1">
        <h2 className="mr-auto flex min-w-0 flex-wrap items-center gap-x-2 text-sm font-semibold text-ink-primary">
          {context.hasDayPages ? (
            <Link
              to="/today"
              search={dateKey === todayKey ? {} : { date: dateKey }}
              title="Open this day"
              className="inline-flex items-center gap-0.5 rounded focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
            >
              {name}
              <ChevronRight className="h-3.5 w-3.5 text-ink-muted" />
            </Link>
          ) : (
            name
          )}
          {(name !== date || effortDisplay.text) && (
            <span className="inline-flex flex-wrap items-center gap-1 text-xs font-normal text-ink-muted">
              {name !== date && <span>{date}</span>}
              {name !== date && effortDisplay.text && <span>·</span>}
              {effortDisplay.text && (
                <span
                  data-over-capacity={effortDisplay.overCapacity ? "true" : undefined}
                  className={
                    effortDisplay.overCapacity
                      ? "inline-flex items-center gap-0.5 font-medium text-warning"
                      : undefined
                  }
                >
                  {effortDisplay.overCapacity && (
                    <AlertTriangle aria-hidden="true" className="h-3 w-3 shrink-0" />
                  )}
                  {effortDisplay.text}
                </span>
              )}
            </span>
          )}
        </h2>
        <button
          type="button"
          aria-label={`Pick items for ${day}`}
          aria-expanded={isPicking}
          onClick={() => setIsPicking(!isPicking)}
          className={`${QUIET_BUTTON} shrink-0`}
        >
          Pick items
        </button>
        <button
          type="button"
          data-add
          aria-label={`Add an item for ${day}`}
          aria-expanded={isAdding}
          // The field would lose the keyboard, and close by itself before the click arrives
          onMouseDown={(e) => e.preventDefault()}
          onClick={() =>
            adding.setDraft((now) =>
              now?.dateKey === dateKey ? null : { dateKey, text: now?.text ?? "" },
            )
          }
          className={`${SECONDARY_BUTTON} shrink-0`}
        >
          <Plus className="h-3.5 w-3.5" />
          Add
        </button>
      </div>
      {(dayCycles.length > 0 || dayTargets.length > 0) && (
        <div className="flex flex-wrap gap-1.5">
          {dayTargets.map((target) => {
            const key = target.projectId
              ? `project:${target.projectId}`
              : `space:${target.spaceId}`;
            const color = target.projectColor ?? target.spaceColor;
            const title = target.projectName ?? target.spaceName;
            const chipClass =
              "inline-flex items-center gap-1.5 rounded border border-border-subtle bg-surface-elevated px-2 py-1 text-xs text-ink-secondary hover:bg-surface-hover hover:text-ink-primary";
            const inner = (
              <>
                <Flag aria-hidden="true" className="h-3 w-3 shrink-0" style={{ color }} />
                <span className="b4-bidi font-medium text-ink-primary">{title}</span>
                {target.projectName && (
                  <span className="b4-bidi text-ink-muted">({target.spaceName})</span>
                )}
                <span className="text-ink-muted">target day</span>
              </>
            );
            return target.projectSlug ? (
              <Link
                key={key}
                to="/s/$slug/p/$projectSlug"
                params={{ slug: target.spaceSlug, projectSlug: target.projectSlug }}
                data-project-target={target.projectId ?? target.spaceId}
                className={chipClass}
              >
                {inner}
              </Link>
            ) : (
              <Link
                key={key}
                to="/s/$slug"
                params={{ slug: target.spaceSlug }}
                search={{ view: "overview" }}
                data-project-target={target.spaceId}
                className={chipClass}
              >
                {inner}
              </Link>
            );
          })}
          {dayCycles.map((cycle) => (
            <Link
              key={cycle.id}
              to="/s/$slug"
              params={{ slug: cycle.spaceSlug }}
              search={{ view: "cycles", cycle: cycle.id }}
              className="inline-flex items-center gap-1.5 rounded border border-border-subtle bg-surface-elevated px-2 py-1 text-xs text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
            >
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ backgroundColor: cycle.spaceColor }}
              />
              <span className="b4-bidi font-medium text-ink-primary">{cycle.name}</span>
              <span className="text-ink-muted">
                {formatDateRange(cycle.startDate, cycle.endDate)}
              </span>
            </Link>
          ))}
        </div>
      )}
      {isAdding && <AddOnDay dateKey={dateKey} context={context} />}
      {isPicking && (
        <ItemPicker
          label={`Items to add for ${day}`}
          searchLabel="Search items without a day"
          params={{ ...props.params, unscheduled: true, topLevelOnly: true }}
          canAdd={(item, activeBlockerCounts) =>
            item.scheduledFor === null && props.isShown(item, activeBlockerCounts)
          }
          emptyText={props.noneToPlan}
          noMatchText="No items without a day match this."
          actions={context.actions}
          labelById={context.index.labelById}
          spaceOf={(item) => spaceOf(item, context)}
          onOpenItem={context.onOpenItem}
          onClose={() => setIsPicking(false)}
          addButtons={(item) => (
            <button
              type="button"
              aria-label={`Plan "${item.title}" for ${day}`}
              onClick={() => props.onPlan(item, dateKey)}
              className={SECONDARY_BUTTON}
            >
              <Plus className="h-3.5 w-3.5" />
              Add
            </button>
          )}
        />
      )}
      {entries.length > 0 ? (
        <div className={LIST_CARD}>
          {entries.map((entry) => (
            <EntryRow
              key={entry.key}
              entry={entry}
              context={context}
              blockerCount={props.activeBlockerCounts[entry.item.id]}
            />
          ))}
        </div>
      ) : (
        !isPicking && !isAdding && <p className="text-sm text-ink-muted">Nothing planned.</p>
      )}
    </section>
  );
}

function EntryRow(props: {
  entry: Entry;
  context: CalendarContext;
  blockerCount: number | undefined;
}) {
  const { entry, context } = props;
  const { item, isClosed } = entry;
  const { actions, index } = context;
  const space = spaceOf(item, context);

  if (entry.kind === "coming") {
    return (
      <button
        type="button"
        aria-label={
          item.parentTitle ? `${item.title}, part of ${item.parentTitle}, comes back` : undefined
        }
        onClick={() => context.onOpenItem(item.id)}
        className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left text-sm text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover/40 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
      >
        <Repeat aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-ink-muted" />
        <span className="min-w-0 break-words">
          <Bidi className="b4-bidi">{item.title}</Bidi>
          {item.parentTitle && (
            <span className="text-ink-muted">
              {" "}
              · <Bidi className="b4-bidi">{item.parentTitle}</Bidi>
            </span>
          )}
        </span>
        <span className="mt-0.5 ml-auto shrink-0 text-xs text-ink-muted">Comes back</span>
      </button>
    );
  }
  const time = timeOfDay(item);
  const rawStartTime = startTimeOf(item);
  const startTime =
    (!entry.span || entry.span.day === 1) && rawStartTime && !item.title.includes(rawStartTime)
      ? rawStartTime
      : null;
  const displayTitle = formatMultiDayTitle(item.title, entry.span);
  return (
    <ItemRow
      item={item}
      displayTitle={displayTitle}
      canceled={isClosed}
      onToggleDone={() => actions.toggleDone(item)}
      onOpen={() => context.onOpenItem(item.id)}
      badges={
        <>
          {(startTime || time !== "any") && (
            <Badge>{startTime ?? capitalize(timeInWords(time).replace("the ", ""))}</Badge>
          )}
          <ItemBadges
            item={item}
            closed={isClosed}
            todayKey={context.todayKey}
            labelById={index.labelById}
            space={space}
            hideDay={entry.kind === "planned"}
            onOpenParent={context.onOpenItem}
            blockerCount={props.blockerCount}
          />
        </>
      }
      menu={
        <ItemMenu
          item={item}
          actions={actions}
          canFocus={context.canFocus}
          statuses={index.spaceById.get(item.spaceId ?? "")?.statuses}
        />
      }
    />
  );
}
