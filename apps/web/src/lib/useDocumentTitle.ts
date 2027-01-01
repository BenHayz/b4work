import type { BootstrapPayload } from "@b4work/contracts";
import { useEffect, useRef } from "react";
import { computeFocusCountdown, formatCountdownMmSs } from "./focusFormat.ts";
import { isModuleOn, isModuleOnAnywhere } from "./modules.ts";
import { listPlaces } from "./places.ts";

function nameOfPage(pathname: string, bootstrap: BootstrapPayload): string | null {
  const place = listPlaces(bootstrap).find(({ path }) => path === pathname);
  if (!place) return null;
  return place.partOf ? `${place.name} · ${place.partOf}` : place.name;
}

/** How many items and requests need this person. */
export function countWaiting(bootstrap: BootstrapPayload): number {
  const todayEnabled = isModuleOn(bootstrap, "today");
  const agentsActive = isModuleOnAnywhere(bootstrap, "agents");
  const { needsMe, pendingProposals } = bootstrap.counts;
  return (todayEnabled || agentsActive ? needsMe : 0) + (agentsActive ? pendingProposals : 0);
}

export function formatDocumentTitle(params: {
  pathname: string;
  bootstrap: BootstrapPayload;
  nowMs?: number;
}): string {
  const { pathname, bootstrap, nowMs = Date.now() } = params;
  const activeFocus = isModuleOn(bootstrap, "today") ? bootstrap.activeFocusSession : null;
  if (activeFocus) {
    const state = computeFocusCountdown(activeFocus, nowMs);
    const rawLabel = activeFocus.label.trim() || "Focus";
    const shortLabel = rawLabel.length > 28 ? `${rawLabel.slice(0, 27)}…` : rawLabel;
    if (state.isPaused) {
      if (state.isOpenEnded) {
        return `(Paused ${formatCountdownMmSs(state.elapsedSec)}) ${shortLabel} · B4Work`;
      }
      if (state.isDone) {
        return `(Paused) ${shortLabel} · B4Work`;
      }
      return `(Paused ${formatCountdownMmSs(state.remainingSec ?? 0)}) ${shortLabel} · B4Work`;
    }
    if (state.isOpenEnded) {
      if (state.needsCheckIn) {
        return "Still focusing? · B4Work";
      }
      return `(${formatCountdownMmSs(state.elapsedSec)}) ${shortLabel} · B4Work`;
    }
    if (state.isDone) {
      return "✓ Focus time is over · B4Work";
    }
    return `(${formatCountdownMmSs(state.remainingSec ?? 0)}) ${shortLabel} · B4Work`;
  }

  const name = nameOfPage(pathname, bootstrap);
  const title = name ? `${name} · B4Work` : "B4Work";
  const waiting = countWaiting(bootstrap);
  return waiting > 0 ? `(${waiting}) ${title}` : title;
}

/**
 * Sound-free dynamic browser tab title: displays live Focus countdown when active,
 * how many items and approvals need this person when there are any, and the name of the view.
 * Updates `document.title` directly from a 1s interval via refs without triggering
 * React re-renders in `AppShell`.
 */
export function useDocumentTitle(pathname: string, bootstrap: BootstrapPayload): void {
  const activeFocusId = isModuleOn(bootstrap, "today")
    ? (bootstrap.activeFocusSession?.id ?? null)
    : null;
  const latestRef = useRef({ pathname, bootstrap });
  latestRef.current = { pathname, bootstrap };

  useEffect(() => {
    document.title = formatDocumentTitle({ pathname, bootstrap, nowMs: Date.now() });
  }, [pathname, bootstrap]);

  useEffect(() => {
    if (!activeFocusId) return;
    const id = setInterval(() => {
      const { pathname: curPath, bootstrap: curBootstrap } = latestRef.current;
      document.title = formatDocumentTitle({
        pathname: curPath,
        bootstrap: curBootstrap,
        nowMs: Date.now(),
      });
    }, 1000);
    return () => clearInterval(id);
  }, [activeFocusId]);

  useEffect(() => {
    return () => {
      document.title = "B4Work";
    };
  }, []);
}
