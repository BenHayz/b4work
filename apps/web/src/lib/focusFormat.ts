import type { FocusSession } from "@b4work/contracts";
import { computeFocusState } from "@b4work/contracts/focus";

export function formatCountdownMmSs(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/** What someone focuses on. Without an item, they may have said nothing about it. */
export function focusLabel({ label }: Pick<FocusSession, "label">): string {
  return label.trim() || "Focus session";
}

export function computeFocusCountdown(session: FocusSession, nowMs: number) {
  return computeFocusState(session, nowMs);
}
