import type { FocusSession } from "@b4work/contracts";
import { canExtendFocusSession } from "@b4work/contracts/focus";

export function formatCountdownMmSs(remainingSeconds: number): string {
  const safe = Math.max(0, Math.floor(remainingSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/** What someone focuses on. Without an item, they may have said nothing about it. */
export function focusLabel({ label }: Pick<FocusSession, "label">): string {
  return label.trim() || "Focus session";
}

export function computeFocusCountdown(session: FocusSession, nowMs: number) {
  const startedMs = Date.parse(session.startedAt);
  const safeStarted = Number.isNaN(startedMs) ? nowMs : startedMs;
  const elapsedSec = Math.max(0, Math.floor((nowMs - safeStarted) / 1000));
  const plannedSec = session.plannedMinutes * 60;
  const remainingSec = Math.max(0, plannedSec - elapsedSec);
  const isDone = remainingSec === 0;
  const canExtend = canExtendFocusSession(session, nowMs);
  return { elapsedSec, plannedSec, remainingSec, isDone, canExtend };
}
