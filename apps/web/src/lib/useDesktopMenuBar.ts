import type { BootstrapPayload, Item, Proposal, TodaySummary } from "@b4work/contracts";
import type {
  DesktopGoPlace,
  DesktopMenuBarState,
  DesktopMenuBarTarget,
  DesktopMenuBarWaitingItem,
} from "@b4work/contracts/desktop";
import { cleanLine } from "@b4work/contracts/text";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { areAgentsOn } from "./agents.ts";
import { api } from "./api.ts";
import { useTodayDateKey } from "./date.ts";
import { focusLabel } from "./focusFormat.ts";
import { isModuleOn, isModuleOnAnywhere } from "./modules.ts";
import { listPlaces } from "./places.ts";
import { queryKeys } from "./queryKeys.ts";
import { countWaiting } from "./useDocumentTitle.ts";

const MAX_WAITING_ENTRIES = 5;
const MAX_TODAY_ENTRIES = 3;

function firstLineOf(raw: string | null | undefined): string {
  if (!raw) return "";
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = cleanLine(line).trim();
    if (cleaned) return cleaned;
  }
  return "";
}

function formatWaitingItemLabel(item: Pick<Item, "title" | "waitingNote">): string {
  const title = cleanLine(item.title).trim();
  const note = firstLineOf(item.waitingNote);
  if (!note) return title;
  return `${title}: ${note}`;
}

function formatProposalLabel(proposal: Pick<Proposal, "title">): string {
  const title = cleanLine(proposal.title).trim();
  if (/^approve\b/i.test(title)) return title;
  return `Approve: ${title}`;
}

function buildGoPlaces(bootstrap: BootstrapPayload): DesktopGoPlace[] {
  const out: DesktopGoPlace[] = [];
  for (const place of listPlaces(bootstrap)) {
    let section: DesktopGoPlace["section"] | null = null;
    if (place.sidebar === "top" || place.id === "review") {
      section = "pages";
    } else if (place.sidebar === "spaces") {
      section = "spaces";
    } else if (place.id === "history") {
      section = "bottom";
    }
    if (!section) continue;
    out.push({
      id: place.id,
      name: place.name,
      path: place.path,
      ...(place.search ? { search: place.search } : {}),
      ...(place.key ? { key: place.key } : {}),
      section,
    });
  }
  return out;
}

/** Pure projection from live workspace queries into the Mac menu bar, Dock menu, and top Go menu. */
export function buildDesktopMenuBarState(params: {
  bootstrap: BootstrapPayload;
  todaySummary?: TodaySummary;
  waitingItemsFallback?: readonly Item[];
  pendingProposals?: readonly Proposal[];
}): DesktopMenuBarState {
  const { bootstrap, todaySummary, waitingItemsFallback, pendingProposals } = params;
  const todayEnabled = isModuleOn(bootstrap, "today");
  const agentsActive = isModuleOnAnywhere(bootstrap, "agents");
  const waitingCount = countWaiting(bootstrap);

  const rawWaitingItems = todayEnabled
    ? (todaySummary?.needsMeItems ?? [])
    : agentsActive
      ? (waitingItemsFallback ?? [])
      : [];
  const itemEntries: DesktopMenuBarWaitingItem[] = rawWaitingItems.map((item) => ({
    kind: "item",
    id: item.id,
    label: formatWaitingItemLabel(item),
  }));

  const globalAgentsOn = areAgentsOn(bootstrap, null);
  const spaceById = new Map(bootstrap.spaces.map(({ space }) => [space.id, space]));
  const activePendingProposals = agentsActive
    ? (pendingProposals ?? []).filter((proposal) => proposal.status === "pending")
    : [];
  const proposalEntries: DesktopMenuBarWaitingItem[] = activePendingProposals.map((proposal) => {
    const space = proposal.spaceId ? spaceById.get(proposal.spaceId) : undefined;
    const useSpaceRoute = !globalAgentsOn && Boolean(space);
    return {
      kind: "proposal",
      id: proposal.id,
      label: formatProposalLabel(proposal),
      path: useSpaceRoute && space ? `/s/${space.slug}` : "/agents",
      ...(useSpaceRoute ? { search: { view: "agents" } } : {}),
    };
  });

  let waitingOverflowTarget: DesktopMenuBarTarget | undefined;
  if (!todayEnabled && agentsActive) {
    if (globalAgentsOn) {
      waitingOverflowTarget = { path: "/agents" };
    } else {
      const enabledAgentSpaces = bootstrap.spaces.filter(
        ({ space, modules }) =>
          !space.archivedAt &&
          modules.some((m) => m.manifest.id === "agents" && m.effectiveEnabled),
      );
      const enabledAgentSpaceById = new Map(
        enabledAgentSpaces.map(({ space }) => [space.id, space]),
      );
      const preferredSpace =
        activePendingProposals
          .map((proposal) =>
            proposal.spaceId ? enabledAgentSpaceById.get(proposal.spaceId) : undefined,
          )
          .find((space) => space !== undefined) ??
        rawWaitingItems
          .map((item) => (item.spaceId ? enabledAgentSpaceById.get(item.spaceId) : undefined))
          .find((space) => space !== undefined) ??
        enabledAgentSpaces[0]?.space;
      if (preferredSpace) {
        waitingOverflowTarget = { path: `/s/${preferredSpace.slug}`, search: { view: "agents" } };
      } else {
        const firstWaitingSpace = rawWaitingItems
          .map((item) => (item.spaceId ? spaceById.get(item.spaceId) : undefined))
          .find((space) => space !== undefined && !space.archivedAt);
        if (firstWaitingSpace) {
          waitingOverflowTarget = { path: `/s/${firstWaitingSpace.slug}` };
        }
      }
    }
  }

  let waitingItems: DesktopMenuBarWaitingItem[];
  if (itemEntries.length + proposalEntries.length <= MAX_WAITING_ENTRIES) {
    waitingItems = [...itemEntries, ...proposalEntries];
  } else {
    // Keep up to two slots for pending approvals so they are never hidden behind a long queue of items
    const reservedForProposals = Math.min(proposalEntries.length, 2);
    const chosenItems = itemEntries.slice(0, MAX_WAITING_ENTRIES - reservedForProposals);
    const chosenProposals = proposalEntries.slice(0, MAX_WAITING_ENTRIES - chosenItems.length);
    waitingItems = [...chosenItems, ...chosenProposals];
  }

  let today: DesktopMenuBarState["today"] = null;
  if (todayEnabled) {
    if (todaySummary) {
      const canceledStatusIds = new Set(
        bootstrap.spaces.flatMap(({ statuses }) =>
          statuses.filter((status) => status.group === "canceled").map((status) => status.id),
        ),
      );
      const openItems = todaySummary.scheduledItems.filter(
        (item) => !item.completedAt && !canceledStatusIds.has(item.statusId ?? ""),
      );
      const doneCount =
        todaySummary.scheduledDoneTotal ??
        todaySummary.scheduledItems.filter((item) => Boolean(item.completedAt)).length;
      const openCount = todaySummary.scheduledOpenTotal ?? openItems.length;
      today = {
        doneCount,
        totalCount: doneCount + openCount,
        openCount,
        nextItems: openItems.slice(0, MAX_TODAY_ENTRIES).map((item) => ({
          id: item.id,
          title: cleanLine(item.title).trim(),
        })),
      };
    } else {
      today = {
        doneCount: 0,
        totalCount: bootstrap.counts.today,
        openCount: bootstrap.counts.today,
        nextItems: [],
      };
    }
  }

  const activeSession = todayEnabled ? bootstrap.activeFocusSession : null;
  const focus = activeSession
    ? {
        id: activeSession.id,
        label: focusLabel(activeSession),
        startedAt: activeSession.startedAt,
        plannedMinutes: activeSession.plannedMinutes,
        status: activeSession.status === "paused" ? ("paused" as const) : ("running" as const),
        pausedAt: activeSession.pausedAt ?? null,
        pausedMs: activeSession.pausedMs ?? 0,
        checkedInAt: activeSession.checkedInAt ?? null,
      }
    : null;

  return {
    waitingCount,
    waitingItems,
    ...(waitingOverflowTarget ? { waitingOverflowTarget } : {}),
    todayEnabled,
    today,
    focus,
    places: buildGoPlaces(bootstrap),
  };
}

/** Keeps the Mac desktop app's menu bar, Dock menu, and top Go menu synced with live workspace state. */
export function useDesktopMenuBar(bootstrap: BootstrapPayload): void {
  const desktop = window.b4workDesktop;
  const enabled = Boolean(desktop?.updateMenuBar) && !bootstrap.isFirstRun;
  const todayKey = useTodayDateKey();
  const todayEnabled = isModuleOn(bootstrap, "today");
  const agentsActive = isModuleOnAnywhere(bootstrap, "agents");

  const todayQuery = useQuery({
    enabled: enabled && todayEnabled,
    queryKey: queryKeys.todaySummary(todayKey),
    queryFn: () => api.getTodaySummary(todayKey),
  });
  const waitingFallbackQuery = useQuery({
    enabled: enabled && !todayEnabled && agentsActive,
    queryKey: queryKeys.desktopMenuBarWaitingItems(),
    queryFn: () =>
      api.listItems({ waitingOn: "me", includeCompleted: false, urgentFirst: true, limit: 10 }),
  });
  const proposalsQuery = useQuery({
    enabled: enabled && agentsActive,
    queryKey: queryKeys.proposals("pending"),
    queryFn: () => api.listProposals({ status: "pending", limit: 10 }),
  });

  const state = useMemo(
    () =>
      enabled
        ? buildDesktopMenuBarState({
            bootstrap,
            todaySummary: todayQuery.data?.summary,
            waitingItemsFallback: waitingFallbackQuery.data?.items,
            pendingProposals: proposalsQuery.data?.proposals,
          })
        : null,
    [
      enabled,
      bootstrap,
      todayQuery.data?.summary,
      waitingFallbackQuery.data?.items,
      proposalsQuery.data?.proposals,
    ],
  );

  const lastSentRef = useRef<string | null>(null);
  useEffect(() => {
    const app = window.b4workDesktop;
    if (!state || !app?.updateMenuBar) return;
    const serialized = JSON.stringify(state);
    if (serialized === lastSentRef.current) return;
    lastSentRef.current = serialized;
    void app.updateMenuBar(state);
  }, [state]);
}
