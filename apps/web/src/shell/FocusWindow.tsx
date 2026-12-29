import type { FocusSession, Item } from "@b4work/contracts";
import { formatDuration } from "@b4work/contracts/date";
import { focusPausedMinutes, PAUSED_AUTO_END_HOURS } from "@b4work/contracts/focus";
import { readItemLinks } from "@b4work/contracts/itemLinks";
import { countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { Pause, Play } from "lucide-react";
import { useId, useState } from "react";
import { ApiError, api } from "../lib/api.ts";
import { useChime } from "../lib/chime.ts";
import { focusLabel, formatCountdownMmSs } from "../lib/focusFormat.ts";
import { describeWholeNumberError, parseWholeNumber } from "../lib/numbers.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import {
  MAX_FOCUS_MINUTES,
  useFocusCountdown,
  useFocusNote,
  useFocusTimer,
} from "../lib/useFocusTimer.ts";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";
import { LengthNotice } from "../ui/LengthNotice.tsx";
import { MarkdownPreview } from "../ui/MarkdownPreview.tsx";
import { SubtaskChecklist } from "../ui/SubtaskChecklist.tsx";
import { Switch } from "../ui/Switch.tsx";

const MAX_NOTE_LENGTH = 500;
const MINUTES_RANGE = { min: 1, max: MAX_FOCUS_MINUTES };

/** The active focus timer and what it is about, without the rest of the app. */
export function FocusWindow(props: {
  session: FocusSession;
  onOpenItem: (itemId: string) => void;
  onClose: () => void;
}) {
  const { session, onClose } = props;
  const { itemId, plannedMinutes } = session;
  const timer = useFocusTimer();
  const {
    isOpenEnded,
    isPaused,
    elapsedSec,
    elapsedMinutes,
    priorPausedMs,
    currentPauseSec,
    plannedSec,
    remainingSec,
    isDone,
    isOvertime,
    overtimeSuggestedMinutes,
    needsCheckIn,
    isOverMax,
    defaultSaveMinutes,
    canExtend,
  } = useFocusCountdown(session);
  const [note, setNote] = useFocusNote(session.id);
  const noteLength = note.trim().length;
  const isNoteTooLong = noteLength > MAX_NOTE_LENGTH;
  const [minutes, setMinutes] = useState("");
  const [minutesError, setMinutesError] = useState<string | null>(null);
  const [hasSound, setHasSound] = useChime();
  const formId = useId();
  const minutesErrorId = useId();

  const { data, isError, error } = useQuery({
    queryKey: queryKeys.item(itemId ?? ""),
    queryFn: () => api.getItem(itemId ?? ""),
    enabled: itemId !== null,
  });
  const isItemMissing =
    itemId !== null &&
    isError &&
    error instanceof ApiError &&
    (error.status === 404 || error.code === "NOT_FOUND");
  const item = itemId !== null && !isError ? data?.item : undefined;
  const priorBreakMinutes = focusPausedMinutes(priorPausedMs);
  const currentPauseMinutes = Math.floor(currentPauseSec / 60);

  const elapsedDisplay =
    elapsedMinutes > MAX_FOCUS_MINUTES ? formatDuration(elapsedMinutes) : String(elapsedMinutes);
  const overtimeSummary =
    plannedMinutes !== null && isOvertime
      ? priorBreakMinutes > 0
        ? `${countOf(plannedMinutes, "minute")} planned, ${elapsedDisplay} focused (with a ${formatDuration(priorBreakMinutes)} break).`
        : `${countOf(plannedMinutes, "minute")} planned, ${elapsedDisplay} since you started.`
      : null;

  async function stop(completedItem?: Item, explicitMinutes?: number) {
    if (isNoteTooLong) return;
    let actualMinutes: number | undefined = explicitMinutes;
    if (actualMinutes === undefined && minutes.trim() !== "") {
      const parsed = parseWholeNumber(minutes, MINUTES_RANGE);
      if (!parsed.ok) {
        setMinutesError(describeWholeNumberError(MINUTES_RANGE));
        return;
      }
      actualMinutes = parsed.value;
    }
    const input = {
      ...(actualMinutes !== undefined ? { actualMinutes } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
    };
    if (await timer.finish(session, input, completedItem)) onClose();
  }

  function openItem(id: string) {
    onClose();
    props.onOpenItem(id);
  }

  const timerDisplay = isOpenEnded
    ? formatCountdownMmSs(elapsedSec)
    : formatCountdownMmSs(remainingSec ?? 0);
  const timerColor = isPaused
    ? "text-ink-secondary"
    : needsCheckIn
      ? "text-warning"
      : isDone
        ? "text-success"
        : "text-ink-primary";

  return (
    <Dialog
      title={focusLabel(session)}
      closeLabel="Keep going"
      hidesPage
      busy={timer.isBusy}
      onClose={onClose}
      actions={
        <>
          <button
            type="button"
            title="Stop the timer without counting the time"
            disabled={timer.isBusy}
            onClick={async () => {
              if (await timer.discard(session)) onClose();
            }}
            className={SECONDARY_BUTTON}
          >
            Discard
          </button>
          {item && !item.completedAt && (
            <button
              type="button"
              disabled={timer.isBusy || isNoteTooLong}
              onClick={() => void stop(item)}
              className={SECONDARY_BUTTON}
            >
              Save and complete item
            </button>
          )}
          <button
            type="submit"
            form={formId}
            disabled={timer.isBusy || isNoteTooLong}
            className={PRIMARY_BUTTON}
          >
            Stop and save
          </button>
        </>
      }
    >
      <div className="space-y-3 py-3 text-center">
        <p
          role="timer"
          className={`text-6xl leading-none font-semibold tabular-nums ${timerColor}`}
        >
          {timerDisplay}
        </p>
        {plannedSec !== null && (
          <div className="mx-auto h-1.5 max-w-xs overflow-hidden rounded-full bg-border-subtle">
            <div
              className={`h-full rounded-full ${
                isPaused ? "bg-warning" : isDone ? "bg-success" : "bg-accent"
              }`}
              style={{ width: `${100 - (100 * (remainingSec ?? 0)) / plannedSec}%` }}
            />
          </div>
        )}
        <div className="space-y-1">
          {isPaused ? (
            <>
              <p className="text-xs font-medium text-warning">
                {isOpenEnded
                  ? "Paused · Until you stop"
                  : isDone
                    ? "Paused · Time is up"
                    : `Paused · ${countOf(plannedMinutes ?? 0, "minute")} planned`}
              </p>
              <p className="text-xs text-ink-secondary">
                {currentPauseMinutes >= 1
                  ? `Paused for ${formatDuration(currentPauseMinutes)} · Ends on its own after ${countOf(PAUSED_AUTO_END_HOURS, "hour")}`
                  : `Time stops counting until you resume · Ends on its own after ${countOf(PAUSED_AUTO_END_HOURS, "hour")}`}
              </p>
            </>
          ) : isOpenEnded ? (
            <>
              <p className={`text-xs ${needsCheckIn ? "font-medium text-warning" : ""}`}>
                {needsCheckIn ? "Still focusing?" : "Until you stop"}
              </p>
              {needsCheckIn && (
                <p className="text-xs text-ink-secondary">
                  It has been {formatDuration(elapsedMinutes)} since you started.
                </p>
              )}
              {!needsCheckIn && isOverMax && (
                <p className="text-xs text-ink-secondary">
                  It has been {formatDuration(elapsedMinutes)} since you started. Enter how long you
                  focused, or discard it.
                </p>
              )}
              {!needsCheckIn && !isOverMax && priorBreakMinutes > 0 && (
                <p className="text-xs text-ink-secondary">
                  With a {formatDuration(priorBreakMinutes)} break
                </p>
              )}
            </>
          ) : (
            <>
              <p className="text-xs">
                {isDone ? "Time is up" : `${countOf(plannedMinutes ?? 0, "minute")} planned`}
              </p>
              {!isDone && priorBreakMinutes > 0 && (
                <p className="text-xs text-ink-secondary">
                  With a {formatDuration(priorBreakMinutes)} break
                </p>
              )}
            </>
          )}
        </div>

        {overtimeSummary && plannedMinutes !== null && (
          <div className="space-y-2 rounded-md border border-border-subtle bg-surface-base px-3 py-2">
            <p className="text-xs text-ink-secondary">{overtimeSummary}</p>
            <div className="flex flex-wrap items-center justify-center gap-2 text-xs">
              <span className="text-ink-secondary">Save</span>
              <button
                type="button"
                aria-label={`Save ${countOf(plannedMinutes, "minute")}`}
                disabled={timer.isBusy || isNoteTooLong}
                onClick={() => void stop(undefined, plannedMinutes)}
                className={SECONDARY_BUTTON}
              >
                {plannedMinutes}
              </button>
              {overtimeSuggestedMinutes !== null && (
                <button
                  type="button"
                  aria-label={`Save ${countOf(overtimeSuggestedMinutes, "minute")}`}
                  disabled={timer.isBusy || isNoteTooLong}
                  onClick={() => void stop(undefined, overtimeSuggestedMinutes)}
                  className={SECONDARY_BUTTON}
                >
                  {overtimeSuggestedMinutes}
                </button>
              )}
            </div>
          </div>
        )}

        <div className="flex flex-wrap justify-center gap-2">
          <button
            type="button"
            disabled={timer.isBusy}
            onClick={() => void (isPaused ? timer.resume(session) : timer.pause(session))}
            className={SECONDARY_BUTTON}
          >
            {isPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
            {isPaused ? "Resume" : "Pause"}
          </button>
          {needsCheckIn && (
            <button
              type="button"
              disabled={timer.isBusy}
              onClick={() => void timer.checkIn(session)}
              className={SECONDARY_BUTTON}
            >
              Still here
            </button>
          )}
          {!isOpenEnded &&
            [5, 15].map((more) => (
              <button
                key={more}
                type="button"
                disabled={timer.isBusy || !canExtend}
                onClick={() => void timer.extend(session, more)}
                className={SECONDARY_BUTTON}
              >
                +{more} minutes
              </button>
            ))}
        </div>
      </div>

      {item ? (
        <section
          aria-label="What it is about"
          className="max-h-[35dvh] space-y-3 overflow-y-auto rounded-md border border-border-subtle bg-surface-base p-3"
        >
          {item.description.trim() && (
            <MarkdownPreview
              markdown={item.description}
              onOpenItem={openItem}
              linkRemoteImages
              className="leading-relaxed text-ink-primary"
            />
          )}
          {Boolean(data?.subtasks.length) && (
            <SubtaskChecklist parentItem={item} onOpenItem={openItem} />
          )}
          {readItemLinks(item.meta).map(({ id, url, title }) => (
            <a
              key={id}
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="b4-bidi block truncate text-xs text-link hover:underline"
            >
              {title ?? url}
            </a>
          ))}
          <button
            type="button"
            onClick={() => openItem(item.id)}
            className={`${QUIET_BUTTON} -ml-3`}
          >
            Open the item
          </button>
        </section>
      ) : (
        isItemMissing && (
          <p className="text-center text-xs text-ink-secondary">
            The linked item is no longer available. Your timer is still active.
          </p>
        )
      )}

      <form
        id={formId}
        onSubmit={(e) => {
          e.preventDefault();
          void stop();
        }}
        className="space-y-1 text-xs"
      >
        <div className="flex items-end gap-3">
          <label className="grid min-w-0 flex-1 gap-1">
            <span>What did you get done? (optional)</span>
            <input
              dir="auto"
              aria-invalid={isNoteTooLong || undefined}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className={FIELD}
            />
          </label>
          <label className="grid w-20 shrink-0 gap-1">
            <span>Minutes</span>
            <input
              type="text"
              inputMode="numeric"
              aria-invalid={Boolean(minutesError) || undefined}
              aria-describedby={minutesError ? minutesErrorId : undefined}
              value={minutes}
              onChange={(e) => {
                setMinutes(e.target.value);
                setMinutesError(null);
              }}
              placeholder={String(defaultSaveMinutes)}
              className={`${FIELD} tabular-nums`}
            />
          </label>
        </div>
        <LengthNotice length={noteLength} max={MAX_NOTE_LENGTH} label="A note" />
        {minutesError && (
          <p id={minutesErrorId} role="alert" className="text-danger">
            {minutesError}
          </p>
        )}
      </form>
      {timer.error && (
        <p role="alert" className="text-xs text-danger">
          {timer.error.message}
        </p>
      )}

      {!isOpenEnded && (
        <div className="flex items-center justify-between gap-3 text-xs">
          <span aria-hidden="true">Sound at the end</span>
          <Switch label="Sound at the end" checked={hasSound} onChange={setHasSound} />
        </div>
      )}
    </Dialog>
  );
}
