import type { Alert, BootstrapPayload, FocusSession } from "@b4work/contracts";
import { OPEN_ENDED_CHECKIN_MINUTES } from "@b4work/contracts/focus";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { areAgentsOn } from "./agents.ts";
import { playChime } from "./chime.ts";
import { computeFocusCountdown, focusLabel } from "./focusFormat.ts";
import { isListening } from "./listeningTab.ts";
import { isModuleOn } from "./modules.ts";
import { inOneWindow, takeBackNotification, tellUser } from "./notifications.ts";
import { countWaiting } from "./useDocumentTitle.ts";

/** Tells the user when a focus timer ends, and returns what tells them about everything else. */
export function useNotifications(
  bootstrap: BootstrapPayload | undefined,
  openItem: (itemId: string) => void,
): (alert: Alert) => void {
  const navigate = useNavigate();
  const hasTimer = bootstrap && isModuleOn(bootstrap, "today");
  useFocusEnd(hasTimer ? bootstrap.activeFocusSession : null);
  useAppBadge(bootstrap ? countWaiting(bootstrap) : null);

  return (alert) =>
    void tellUser(alert, () => {
      if (alert.itemId) return openItem(alert.itemId);
      if (alert.route === "/today") {
        void navigate({ to: "/today" });
        return;
      }
      const space = bootstrap?.spaces.find((entry) => entry.space.id === alert.spaceId)?.space;
      if (bootstrap && !areAgentsOn(bootstrap, null) && space) {
        // Only some Spaces have agents, so there is no page for all of them
        const params = { slug: space.slug };
        void navigate({ to: "/s/$slug", params, search: { view: "agents" } });
      } else {
        void navigate({ to: "/agents" });
      }
    });
}

function useFocusEnd(session: FocusSession | null): void {
  const { id, label, startedAt, plannedMinutes, status, pausedAt, pausedMs, checkedInAt } =
    session ?? {};
  // biome-ignore lint/correctness/useExhaustiveDependencies: the session is a new object each time
  useEffect(() => {
    if (!session) return;
    const state = computeFocusCountdown(session, Date.now());
    if (state.isPaused) return;

    if (state.isOpenEnded) {
      if (state.msUntilCheckIn === null || state.msUntilCheckIn === 0) return;
      const timer = setTimeout(() => {
        if (!isListening()) return;
        const hours = Math.round(OPEN_ENDED_CHECKIN_MINUTES / 60);
        const checkIn = `focus-checkin:${id}:${pausedMs ?? 0}`;
        void tellUser({
          id: checkIn,
          topic: "focus",
          title: "Still focusing?",
          text: `${focusLabel(session)} — ${hours} hours so far`,
        });
      }, state.msUntilCheckIn);
      return () => {
        clearTimeout(timer);
        takeBackNotification("focus");
      };
    }

    if (state.remainingMs === null || state.remainingMs === 0) return;
    const timer = setTimeout(() => {
      // Someone may have stopped or paused it in another tab
      if (!isListening()) return;
      const end = `focus:${id}:${plannedMinutes}:${pausedMs ?? 0}`;
      void inOneWindow(`chime:${end}`, playChime);
      void tellUser({
        id: end,
        topic: "focus",
        title: "Focus time is over",
        text: label ?? "",
      });
    }, state.remainingMs);
    return () => {
      clearTimeout(timer);
      takeBackNotification("focus");
    };
  }, [id, label, startedAt, plannedMinutes, status, pausedAt, pausedMs, checkedInAt]);
}

/** Where B4Work is an app, its icon says how much waits for the user. */
function useAppBadge(count: number | null): void {
  useEffect(() => {
    if (count === null) return;
    // Zero takes the badge away
    navigator.setAppBadge?.(count).catch(() => {});
    if (!window.b4workDesktop?.updateMenuBar) {
      void window.b4workDesktop?.showCount(count);
    }
  }, [count]);
}
