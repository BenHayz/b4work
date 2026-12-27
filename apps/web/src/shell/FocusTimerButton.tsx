import type { FocusSession } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { Timer } from "lucide-react";
import { focusLabel, formatCountdownMmSs } from "../lib/focusFormat.ts";
import { useFocusCountdown } from "../lib/useFocusTimer.ts";

/** The running timer, on every page. A click opens the focus window. */
export function FocusTimerButton(props: {
  session: FocusSession;
  /** Only the time, where there is little room. */
  compact?: boolean;
  onOpen: () => void;
}) {
  const label = focusLabel(props.session);
  const { remainingSec, isDone } = useFocusCountdown(props.session);
  const minutesLeft = `${countOf(Math.ceil(remainingSec / 60), "minute")} left`;
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      // Changes once a minute, so that screen readers don't say every second
      aria-label={`Focus timer: ${label}, ${isDone ? "time is up" : minutesLeft}`}
      title={label}
      onClick={props.onOpen}
      className={`flex items-center border border-accent/40 bg-accent/10 text-xs font-medium text-ink-primary focus-visible:outline-hidden hover:bg-accent/20 focus-visible:ring-2 focus-visible:ring-accent ${
        props.compact ? "gap-1.5 rounded-full px-2.5 py-1" : "gap-2 rounded-lg px-3 py-2.5"
      }`}
    >
      <Timer className={`h-3.5 w-3.5 shrink-0 ${isDone ? "text-success" : "text-accent"}`} />
      {!props.compact && <span className="b4-bidi min-w-0 flex-1 truncate text-left">{label}</span>}
      <span className={`shrink-0 tabular-nums ${isDone ? "text-success" : ""}`}>
        {isDone ? "Time is up" : formatCountdownMmSs(remainingSec)}
      </span>
    </button>
  );
}
