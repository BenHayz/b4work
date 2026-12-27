import type { Item } from "@b4work/contracts";
import { formatDuration } from "@b4work/contracts/date";
import { capitalize, countOf } from "@b4work/contracts/words";
import { Link } from "@tanstack/react-router";
import { ChevronRight, Plus, Repeat } from "lucide-react";
import { useState } from "react";
import type { ListItemsParams } from "../../lib/api.ts";
import { dayInWords, formatHumanDateKey } from "../../lib/date.ts";
import { startTimeOf, timeInWords, timeOfDay } from "../../lib/timeOfDay.ts";
import { Badge, ItemBadges } from "../../ui/ItemBadges.tsx";
import { ItemMenu } from "../../ui/ItemMenu.tsx";
import { ItemPicker } from "../../ui/ItemPicker.tsx";
import { ItemRow } from "../../ui/ItemRow.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { AddOnDay } from "./AddOnDay.tsx";
import { type CalendarContext, spaceOf } from "./context.ts";
import type { Period } from "./days.ts";
import { type Entry, minutesToDo } from "./entries.ts";

/** What each day of the small calendar needs. */
interface DayProps {
  days: ReadonlyMap<string, Entry[]>;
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
  context: CalendarContext;
  shownDay: string;
  onShowDay: (dateKey: string) => void;
}) {
  const { period, days, context, shownDay } = props;
  return (
    <div className="rounded-lg border border-border-subtle bg-surface-elevated">
      <table aria-label={period.name} className="w-full table-fixed">
        <thead>
          <tr>
            {period.weeks[0]?.map((dateKey) => (
              <th key={dateKey} scope="col" className="h-8 text-xs font-medium text-ink-muted">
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
                const open = entries.filter(({ isClosed }) => !isClosed);
                const isShown = dateKey === shownDay;
                const isToday = dateKey === context.todayKey;
                const day = capitalize(dayInWords(dateKey, context.todayKey));
                return (
                  <td key={dateKey} className="p-0.5">
                    <button
                      type="button"
                      aria-pressed={isShown}
                      aria-current={isToday ? "date" : undefined}
                      aria-label={
                        entries.length > 0 ? `${day}, ${countOf(entries.length, "item")}` : day
                      }
                      onClick={() => props.onShowDay(dateKey)}
                      className={`flex h-11 w-full flex-col items-center gap-1 rounded-md pt-1 text-sm outline-hidden focus-visible:ring-2 focus-visible:ring-accent ${
                        isShown ? "bg-accent/20" : "hover:bg-surface-hover"
                      }`}
                    >
                      <span
                        className={`flex h-6 min-w-6 items-center justify-center rounded-full ${
                          isToday
                            ? "bg-accent font-medium text-white"
                            : period.has(dateKey)
                              ? "text-ink-primary"
                              : "text-ink-muted"
                        }`}
                      >
                        {Number(dateKey.slice(8))}
                      </span>
                      <span aria-hidden="true" className="flex gap-0.5">
                        {(open.length > 0 ? open : entries.slice(0, 1))
                          .slice(0, MOST_DOTS)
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
  const minutes = minutesToDo(entries);
  const isAdding = adding.draft?.dateKey === dateKey;
  const facts = [name !== date && date, minutes > 0 && `~${formatDuration(minutes)}`];

  return (
    <section aria-label={name} data-date-key={dateKey} className="space-y-2">
      <div className="flex items-center gap-1">
        <h2 className="mr-auto flex min-w-0 flex-wrap items-center gap-x-2 text-sm font-semibold text-ink-primary">
          {context.hasDayPages ? (
            <Link
              to="/today"
              search={dateKey === todayKey ? {} : { date: dateKey }}
              title="Open this day"
              className="inline-flex items-center gap-0.5 rounded outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
            >
              {name}
              <ChevronRight className="h-3.5 w-3.5 text-ink-muted" />
            </Link>
          ) : (
            name
          )}
          <span className="text-xs font-normal text-ink-muted">
            {facts.filter(Boolean).join(" · ")}
          </span>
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
      {isAdding && <AddOnDay dateKey={dateKey} context={context} />}
      {isPicking && (
        <ItemPicker
          label={`Items to add for ${day}`}
          searchLabel="Search items without a day"
          params={{ ...props.params, unscheduled: true, topLevelOnly: true }}
          canAdd={(item) =>
            item.scheduledFor === null && props.isShown(item, props.activeBlockerCounts)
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
        onClick={() => context.onOpenItem(item.id)}
        className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left text-sm text-ink-secondary outline-hidden hover:bg-surface-hover/40 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
      >
        <Repeat aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-ink-muted" />
        <span className="min-w-0 break-words">{item.title}</span>
        <span className="mt-0.5 ml-auto shrink-0 text-xs text-ink-muted">Comes back</span>
      </button>
    );
  }
  const time = timeOfDay(item);
  const startTime = startTimeOf(item);
  return (
    <ItemRow
      item={item}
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
