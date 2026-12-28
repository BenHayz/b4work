import { formatDuration, formatMultiDayTitle } from "@b4work/contracts/date";
import { useDraggable } from "@dnd-kit/core";
import { CalendarClock, Repeat } from "lucide-react";
import type { CSSProperties } from "react";
import { dayInWords, formatHumanDateKey } from "../../lib/date.ts";
import { startTimeOf } from "../../lib/timeOfDay.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { CompleteButton } from "../../ui/CompleteButton.tsx";
import { Badge, ParentBadge, WaitingBadge } from "../../ui/ItemBadges.tsx";
import { type CalendarContext, spaceOf } from "./context.ts";
import type { Entry } from "./entries.ts";

/**
 * An item on a day of the big calendar: one line of a month, or its whole title in a week. It has the
 * color of its Space. The mouse or a finger can take it to another day.
 */
export function EntryCard(props: { entry: Entry; context: CalendarContext; whole?: boolean }) {
  const { entry, context, whole } = props;
  const { item, kind, isClosed } = entry;
  const { actions, todayKey } = context;
  const space = spaceOf(item, context);
  const isComing = kind === "coming";
  const isLate = entry.isDue && !isClosed && entry.dateKey < todayKey;
  const needsMe = !isClosed && !isComing && item.waitingOn === "me";
  const rawStartTime = startTimeOf(item);
  const startTime =
    (!entry.span || entry.span.day === 1) && rawStartTime && !item.title.includes(rawStartTime)
      ? rawStartTime
      : null;
  const displayTitle = formatMultiDayTitle(item.title, entry.span);
  const { listeners, setNodeRef, isDragging } = useDraggable({
    id: entry.key,
    data: { entry },
    disabled: isComing,
  });

  return (
    <li
      ref={setNodeRef}
      {...listeners}
      data-entry={entry.key}
      style={space && ({ "--tint": space.color } as CSSProperties)}
      className={`relative flex min-w-0 touch-manipulation gap-1 rounded border px-1 text-xs ${
        whole ? "items-start py-1" : "min-h-[1.375rem] items-center py-0.5 pointer-coarse:min-h-7"
      } ${
        isComing
          ? "border-border-strong border-dashed hover:bg-surface-hover"
          : kind === "due"
            ? `${isLate ? "border-amber-500/60" : "border-sky-500/50"} hover:bg-surface-hover`
            : space
              ? "border-transparent bg-[color-mix(in_oklab,var(--tint)_18%,var(--color-surface-elevated))] hover:bg-[color-mix(in_oklab,var(--tint)_30%,var(--color-surface-elevated))]"
              : "border-transparent bg-surface-hover/70 hover:bg-surface-hover"
      } ${isDragging ? "opacity-40" : ""}`}
    >
      {isComing ? (
        <span className="flex h-4 w-3.5 shrink-0 items-center text-ink-muted">
          <Repeat aria-hidden="true" className="h-3 w-3" />
        </span>
      ) : (
        <span className="flex h-4 shrink-0 items-center">
          <CompleteButton
            small
            title={item.title}
            done={item.completedAt !== null}
            canceled={isClosed}
            color={space?.color}
            onToggle={() => actions.toggleDone(item)}
          />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <button
          type="button"
          data-stop
          data-item-trigger={item.id}
          title={describe(entry, space?.name, todayKey)}
          aria-label={
            item.parentTitle
              ? [
                  startTime ? `${startTime} ${displayTitle}` : displayTitle,
                  `part of ${item.parentTitle}`,
                  isComing && "comes back",
                  entry.isDue && !isClosed && (isLate ? "overdue" : "due"),
                  !whole && needsMe && "needs me",
                  !whole &&
                    !isClosed &&
                    !isComing &&
                    item.waitingOn === "other" &&
                    (item.waitingNote?.trim() ? `waiting: ${item.waitingNote.trim()}` : "waiting"),
                ]
                  .filter(Boolean)
                  .join(", ")
              : undefined
          }
          onClick={() => context.onOpenItem(item.id)}
          className={`block w-full text-left leading-4 focus-visible:outline-hidden after:absolute after:inset-0 after:rounded focus-visible:after:ring-2 focus-visible:after:ring-accent ${
            startTime ? "" : "b4-bidi"
          } ${whole ? "break-words" : "truncate"} ${
            isClosed
              ? "text-ink-muted line-through"
              : isComing
                ? "text-ink-secondary"
                : "text-ink-primary"
          }`}
        >
          {startTime ? (
            <>
              <span className="text-ink-secondary">{startTime} </span>
              <Bidi className="b4-bidi">{displayTitle}</Bidi>
            </>
          ) : (
            displayTitle
          )}
          {/* The looks say the same (when parentTitle is set, aria-label carries the full text) */}
          {!item.parentTitle && (
            <span className="sr-only">
              {isComing && ", comes back"}
              {entry.isDue && !isClosed && (isLate ? ", overdue" : ", due")}
              {!whole && needsMe && ", needs me"}
              {!whole &&
                !isClosed &&
                !isComing &&
                item.waitingOn === "other" &&
                (item.waitingNote?.trim() ? `, waiting: ${item.waitingNote.trim()}` : ", waiting")}
            </span>
          )}
        </button>
        {whole && (
          <div className="mt-1 flex flex-wrap items-center gap-1 text-2xs text-ink-secondary empty:hidden">
            <ParentBadge item={item} />
            {!isClosed && item.estimatedMinutes !== null && (
              <span>~{formatDuration(item.estimatedMinutes)}</span>
            )}
            {!isClosed && entry.isDue && (
              <Badge tone={isLate ? "amber" : "sky"}>{isLate ? "Overdue" : "Due"}</Badge>
            )}
            {!isClosed && !isComing && (
              <WaitingBadge waitingOn={item.waitingOn} note={item.waitingNote} />
            )}
          </div>
        )}
      </div>
      {!whole && needsMe && (
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" title="Needs me" />
      )}
      {!whole && entry.isDue && !isClosed && (
        <CalendarClock
          aria-hidden="true"
          className={`h-3 w-3 shrink-0 ${isLate ? "text-amber-300" : "text-sky-300"}`}
        />
      )}
    </li>
  );
}

/** For the pointer: the whole title, and what the colors mean. */
function describe(
  { item, kind, isDue, isClosed, span }: Entry,
  spaceName: string | undefined,
  todayKey: string,
) {
  const day = item.scheduledFor ?? item.dueAt?.slice(0, 10);
  const endDate = typeof item.meta.endDate === "string" ? item.meta.endDate : null;
  const endTime = typeof item.meta.endTime === "string" ? item.meta.endTime : null;
  return [
    formatMultiDayTitle(item.title, span),
    item.parentTitle,
    spaceName,
    !isClosed &&
      kind !== "coming" &&
      item.waitingOn === "other" &&
      (item.waitingNote?.trim() ? `waiting: ${item.waitingNote.trim()}` : "waiting"),
    span && endDate && `ends ${formatHumanDateKey(endDate)}${endTime ? ` at ${endTime}` : ""}`,
    isDue && !isClosed && "due on this day",
    kind === "coming" && day && `comes back once the one for ${dayInWords(day, todayKey)} is done`,
  ]
    .filter(Boolean)
    .join(" · ");
}
