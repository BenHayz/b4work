import type { Alert, BootstrapPayload, FocusSession } from "@b4work/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { areAgentsOn } from "./agents.ts";
import { playChime } from "./chime.ts";
import { computeFocusCountdown } from "./focusFormat.ts";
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
  useAppBadge(bootstrap ? countWaiting(bootstrap) : 0);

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
  const { id, label, startedAt, plannedMinutes } = session ?? {};
  // biome-ignore lint/correctness/useExhaustiveDependencies: the session is a new object each time
  useEffect(() => {
    if (!session) return;
    const { remainingSec } = computeFocusCountdown(session, Date.now());
    if (remainingSec === 0) return;
    const timer = setTimeout(() => {
      // Someone may have stopped it in another tab
      if (!isListening()) return;
      const end = `focus:${id}:${plannedMinutes}`;
      void inOneWindow(`chime:${end}`, playChime);
      void tellUser({
        id: end,
        topic: "focus",
        title: "Focus time is over",
        text: label ?? "",
      });
    }, remainingSec * 1000);
    return () => {
      clearTimeout(timer);
      takeBackNotification("focus");
    };
  }, [id, label, startedAt, plannedMinutes]);
}

/** Where B4Work is an app, its icon says how much waits for the user. */
function useAppBadge(count: number): void {
  useEffect(() => {
    // Zero takes the badge away
    navigator.setAppBadge?.(count).catch(() => {});
    void window.b4workDesktop?.showCount(count);
  }, [count]);
}
