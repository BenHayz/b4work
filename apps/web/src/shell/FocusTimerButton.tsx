import type { FocusSession } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { Pause, Play, Timer } from "lucide-react";
import { focusLabel, formatCountdownMmSs } from "../lib/focusFormat.ts";
import { useFocusCountdown, useFocusTimer } from "../lib/useFocusTimer.ts";

/** The active focus timer, on every page. Click to open its window, or click Pause/Resume directly. */
export function FocusTimerButton(props: {
  session: FocusSession;
  /** Only the time, where there is little room. */
  compact?: boolean;
  onOpen: () => void;
}) {
  const label = focusLabel(props.session);
  const timer = useFocusTimer();
  const { isOpenEnded, isPaused, elapsedSec, remainingSec, isDone, needsCheckIn } =
    useFocusCountdown(props.session);

  const activeMins = Math.max(1, Math.round(elapsedSec / 60));
  const leftMins = Math.ceil((remainingSec ?? 0) / 60);

  let statusForScreenReader: string;
  let timeText: string;
  if (isPaused) {
    if (isOpenEnded) {
      statusForScreenReader = `paused at ${countOf(activeMins, "minute")}`;
      timeText = `Paused · ${formatCountdownMmSs(elapsedSec)}`;
    } else if (isDone) {
      statusForScreenReader = "paused, time is up";
      timeText = "Paused";
    } else {
      statusForScreenReader = `paused, ${countOf(leftMins, "minute")} left`;
      timeText = `Paused · ${formatCountdownMmSs(remainingSec ?? 0)}`;
    }
  } else if (isOpenEnded) {
    statusForScreenReader = needsCheckIn
      ? `${countOf(activeMins, "minute")} so far, still focusing?`
      : `${countOf(activeMins, "minute")} so far`;
    timeText = needsCheckIn
      ? `Still there? · ${formatCountdownMmSs(elapsedSec)}`
      : formatCountdownMmSs(elapsedSec);
  } else if (isDone) {
    statusForScreenReader = "time is up";
    timeText = "Time is up";
  } else {
    statusForScreenReader = `${countOf(leftMins, "minute")} left`;
    timeText = formatCountdownMmSs(remainingSec ?? 0);
  }

  const isAttention = isPaused || needsCheckIn;
  const shellTone = isAttention
    ? "border-warning/40 bg-warning/10"
    : "border-accent/40 bg-accent/10";
  const dividerTone = isAttention ? "border-warning/30" : "border-accent/30";
  const hoverTone = isAttention ? "hover:bg-warning/20" : "hover:bg-accent/20";
  const iconTone = isPaused
    ? "text-warning"
    : needsCheckIn
      ? "text-warning"
      : isDone
        ? "text-success"
        : "text-accent";
  const timeTone = isPaused
    ? "text-ink-secondary"
    : needsCheckIn
      ? "text-warning"
      : isDone
        ? "text-success"
        : "";

  return (
    <div
      className={`flex items-center border text-xs font-medium text-ink-primary forced-colors:border-[ButtonBorder] ${shellTone} ${
        props.compact ? "rounded-full" : "rounded-lg"
      }`}
    >
      <button
        type="button"
        aria-haspopup="dialog"
        // Changes once a minute, so that screen readers don't say every second
        aria-label={`Focus timer: ${label}, ${statusForScreenReader}`}
        title={label}
        onClick={props.onOpen}
        className={`flex min-w-0 flex-1 items-center focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent ${hoverTone} ${
          props.compact
            ? "gap-1.5 rounded-l-full py-1 pr-1.5 pl-2.5"
            : "gap-2 rounded-l-lg py-2.5 pr-2 pl-3"
        }`}
      >
        <Timer className={`h-3.5 w-3.5 shrink-0 ${iconTone}`} />
        {!props.compact && (
          <span className="b4-bidi min-w-0 flex-1 truncate text-left">{label}</span>
        )}
        <span className={`shrink-0 tabular-nums ${timeTone}`}>{timeText}</span>
      </button>
      <button
        type="button"
        aria-label={isPaused ? "Resume focus timer" : "Pause focus timer"}
        title={isPaused ? "Resume" : "Pause"}
        disabled={timer.isBusy}
        onClick={() => void (isPaused ? timer.resume(props.session) : timer.pause(props.session))}
        className={`flex shrink-0 items-center justify-center border-l text-ink-secondary focus-visible:outline-hidden hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 ${dividerTone} ${hoverTone} ${
          props.compact ? "rounded-r-full py-1 pr-2 pl-1.5" : "rounded-r-lg px-2.5 py-2.5"
        }`}
      >
        {isPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}
