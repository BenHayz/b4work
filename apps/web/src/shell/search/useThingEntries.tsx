import type { BootstrapPayload, SearchResult } from "@b4work/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { areAgentsOn } from "../../lib/agents.ts";
import { api } from "../../lib/api.ts";
import { formatHumanDateKey, useTodayDateKey } from "../../lib/date.ts";
import { isModuleOn, isModuleOnAnywhere } from "../../lib/modules.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { readRecentlyOpened } from "../../lib/recentlyOpened.ts";
import { queueItemUpdate } from "../../lib/useItemMutations.ts";
import { useOpenPage } from "../../lib/useOpenPage.ts";
import { useUndoableChange } from "../../lib/useUndoableChange.ts";
import { Badge, WaitingBadge } from "../../ui/ItemBadges.tsx";
import { PriorityBadge } from "../../ui/PriorityBadge.tsx";
import { ThingIcon } from "../../ui/ThingIcon.tsx";
import type { Entry } from "./entries.ts";
import type { Here } from "./useHere.ts";

/** Items and pages, to open them: what the server found, what was open last, and what is pinned. */
export function useThingEntries(props: {
  bootstrap: BootstrapPayload;
  here: Here;
  onOpenItem: (itemId: string, find?: string) => void;
  goTo: (place: { path: string; search: Record<string, string> }) => void;
  /** Closes the search window, because messages and pages would be behind it. */
  close: () => void;
}) {
  const { bootstrap, here, goTo, close } = props;
  const queryClient = useQueryClient();
  const todayKey = useTodayDateKey();
  const change = useUndoableChange();
  const { openPage } = useOpenPage({ bootstrap, spaceId: null, tabSpaceId: here.space?.id });

  function planForToday({ id, title }: SearchResult): void {
    change.mutate({
      run: async (options) => {
        await queueItemUpdate(queryClient, id, { scheduledFor: todayKey }, options);
        return `Scheduled "${title}" for today`;
      },
    });
  }

  function open(
    thing: Pick<SearchResult, "entityType" | "id" | "spaceId" | "matchSource" | "dateKey">,
    find?: string,
  ): void {
    close();
    const query = find?.trim() || undefined;
    if (thing.entityType === "item") {
      if (query && thing.matchSource === "comment") props.onOpenItem(thing.id, query);
      else props.onOpenItem(thing.id);
    } else if (thing.entityType === "habit") {
      const space = thing.spaceId
        ? bootstrap.spaces.find((entry) => entry.space.id === thing.spaceId)?.space
        : undefined;
      const habitSearch: Record<string, string> = {
        habit: thing.id,
        ...(thing.dateKey ? { habitDate: thing.dateKey } : {}),
      };
      if (isModuleOn(bootstrap, "habits")) {
        goTo({ path: "/habits", search: habitSearch });
      } else if (space) {
        goTo({ path: `/s/${space.slug}`, search: { view: "habits", ...habitSearch } });
      }
    } else {
      openPage(thing, query ? { find: query } : undefined);
    }
  }

  function toEntry(result: SearchResult, find?: string): Entry {
    const {
      entityType,
      id,
      title,
      snippet,
      spaceId,
      completed,
      archived,
      spaceArchived,
      waitingOn,
    } = result;
    const space = bootstrap.spaces.find((entry) => entry.space.id === spaceId)?.space;
    const isInArchivedSpace = Boolean(spaceArchived || space?.archivedAt);
    const isOpenItem = entityType === "item" && !completed && !archived && !isInArchivedSpace;
    const isPlanned = result.scheduledFor === todayKey && waitingOn !== "date";
    return {
      id: `${entityType}:${id}`,
      kind: "thing",
      name: title,
      parentName: entityType === "item" ? (result.parentTitle ?? undefined) : undefined,
      detail: space?.name,
      icon: <ThingIcon type={entityType} isDone={completed} color={space?.color} />,
      isDone: completed,
      excerpt: snippet
        ? {
            from:
              result.matchSource === "comment"
                ? "In a comment:"
                : result.matchSource === "habit_note" && result.dateKey
                  ? `${formatHumanDateKey(result.dateKey)}:`
                  : undefined,
            text: snippet,
          }
        : undefined,
      badges: (
        <>
          {(archived || isInArchivedSpace) && <Badge>Archived</Badge>}
          {isOpenItem && (result.priority === "urgent" || result.priority === "high") && (
            <PriorityBadge priority={result.priority} />
          )}
          {isOpenItem &&
            (waitingOn === "me" || (waitingOn === "agent" && areAgentsOn(bootstrap, spaceId))) && (
              <WaitingBadge waitingOn={waitingOn} />
            )}
        </>
      ),
      alternative:
        isOpenItem && !isPlanned && isModuleOn(bootstrap, "today")
          ? {
              name: "Plan it for today",
              run: () => {
                close();
                planForToday(result);
              },
            }
          : undefined,
      run: () => open(result, find),
    };
  }

  const pinned = (bootstrap.pins ?? []).flatMap((pin): Entry[] => {
    const { entityType, id, title } = pin;
    if (entityType === "smart_view") {
      return [
        {
          id: `place:view:${id}`,
          kind: "place",
          name: title,
          detail: "View",
          icon: <ThingIcon type="smart_view" icon={pin.icon} />,
          run: () => goTo({ path: "/views", search: { view: id } }),
        },
      ];
    }
    if (entityType === "page" && !isModuleOnAnywhere(bootstrap, "pages")) return [];
    const { spaceId, spaceColor } = pin;
    const isDone = entityType === "item" && pin.completed;
    return [
      {
        id: `${entityType}:${id}`,
        kind: "thing",
        name: title,
        parentName: entityType === "item" ? (pin.parentTitle ?? undefined) : undefined,
        detail: bootstrap.spaces.find((entry) => entry.space.id === spaceId)?.space.name,
        icon: <ThingIcon type={entityType} isDone={isDone} color={spaceColor} />,
        isDone,
        run: () => open(pin),
      },
    ];
  });

  // What was open when the window opened. Later changes would only move the list.
  const [recentIds] = useState(readRecentlyOpened);
  const recentQuery = useQuery({
    queryKey: queryKeys.searchResults(recentIds),
    queryFn: () => api.getSearchResults(recentIds),
    enabled: recentIds.length > 0,
  });
  const recent = (recentQuery.data?.results ?? [])
    .filter(({ id }) => !here.openIds.includes(id))
    .map((result) => toEntry(result));

  return {
    toEntry,
    pinned,
    recent,
    /** Whether the list can show without moving a moment later. */
    isReady: !recentQuery.isLoading || recentQuery.failureCount > 0,
  };
}
