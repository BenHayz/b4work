import type { BootstrapPayload, CreateItemInput } from "@b4work/contracts";
import { useCallback } from "react";
import { useTodayDateKey } from "./date.ts";
import { type ParsedQuickCapture, parseQuickCapture } from "./quickParse.ts";
import { activeSpaces } from "./spaces.ts";

/**
 * Reads a line like "Order tiles #home !high due:fri", with the Spaces and labels of this person.
 * When the line says no Space, it can use the labels of the one it is for.
 */
export function useQuickCapture(
  bootstrap: Pick<BootstrapPayload, "modules" | "spaces" | "labels">,
): (text: string, forSpaceId?: string, defaultDateKey?: string) => ParsedQuickCapture {
  const { modules, spaces, labels } = bootstrap;
  const todayKey = useTodayDateKey();
  return useCallback(
    (text, forSpaceId, defaultDateKey) => {
      const openSpaces = activeSpaces(spaces);
      const parse = (allowAgent: boolean) =>
        parseQuickCapture(
          text,
          todayKey,
          openSpaces.map((s) => s.space),
          labels,
          { allowAgent, defaultSpaceId: forSpaceId, defaultDateKey },
        );
      const parsed = parse(true);
      // "@agent" only means something where agents are switched on
      const space = spaces.find((s) => s.space.id === (parsed.spaceId ?? forSpaceId));
      const agents = (space?.modules ?? modules).find((m) => m.manifest.id === "agents");
      const canUseAgent = space ? agents?.effectiveEnabled : agents?.globalMode === "enabled";
      return canUseAgent ? parsed : parse(false);
    },
    [modules, spaces, labels, todayKey],
  );
}

/** What such a line says about the new item, apart from its Space. */
export function capturedFields(
  parsed: ParsedQuickCapture,
): { title: string } & Partial<CreateItemInput> {
  return {
    title: parsed.title,
    priority: parsed.priority,
    scheduledFor: parsed.scheduledFor,
    startTime: parsed.startTime,
    dueAt: parsed.dueAt,
    estimatedMinutes: parsed.estimatedMinutes,
    daySlot: parsed.daySlot,
    repeatRule: parsed.repeatRule,
    waitingOn: parsed.waitingOn,
    waitingNote: parsed.waitingNote,
    labelIds: parsed.labelIds.length > 0 ? parsed.labelIds : undefined,
  };
}
