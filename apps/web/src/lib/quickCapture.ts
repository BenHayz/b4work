import type {
  BootstrapPayload,
  CreateItemInput,
  InstantiateItemTemplateInput,
} from "@b4work/contracts";
import {
  type ItemLink,
  inferItemLinkKind,
  MAX_ITEM_LINK_TITLE_LEN,
  MAX_ITEM_LINKS,
  normalizeItemLinkKey,
  shortAddress,
  stripTrackingParams,
  validateItemLinkUrl,
} from "@b4work/contracts/itemLinks";
import { useCallback } from "react";
import { createClientBatchId } from "./batchId.ts";
import { useTodayDateKey } from "./date.ts";
import { type ParsedQuickCapture, type ParsedQuickLink, parseQuickCapture } from "./quickParse.ts";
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

/** Builds deduplicated item links from parsed quick-capture links and an optional extra URL (such as `?url=…`). */
export function buildCapturedLinks(
  parsedLinks: readonly ParsedQuickLink[],
  extraUrl?: string,
): ItemLink[] {
  const out: ItemLink[] = [];
  const seen = new Set<string>();
  const push = (url: string, title: string, kind: ItemLink["kind"]) => {
    if (out.length >= MAX_ITEM_LINKS) return;
    const key = normalizeItemLinkKey(url);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      id: createClientBatchId(),
      url,
      title: title.slice(0, MAX_ITEM_LINK_TITLE_LEN),
      kind,
    });
  };

  if (extraUrl) {
    const checked = validateItemLinkUrl(stripTrackingParams(extraUrl));
    if (checked.ok) {
      push(checked.url, shortAddress(checked.url), inferItemLinkKind(checked.url));
    }
  }
  for (const link of parsedLinks) {
    push(link.url, link.title, link.kind);
  }
  return out;
}

/** What such a line says about the new item, apart from its Space. */
export function capturedFields(
  parsed: ParsedQuickCapture,
  options?: { extraUrl?: string; notes?: string },
): { title: string } & Partial<CreateItemInput> {
  const links = buildCapturedLinks(parsed.links, options?.extraUrl);
  const notes = options?.notes?.trim();
  return {
    title: parsed.title,
    ...(notes ? { description: notes } : {}),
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
    ...(links.length > 0 ? { meta: { links } } : {}),
  };
}

/**
 * Quick-capture overrides to layer on top of a Space item template.
 * Omits empty titles (so metadata-only lines keep the template's title) and leaves
 * unset fields or `"none"` priority out so template defaults stay intact.
 */
export function capturedTemplateOverrides(
  parsed: ParsedQuickCapture,
): Omit<InstantiateItemTemplateInput, "spaceId" | "templateId"> {
  const captured = capturedFields(parsed);
  const out: Omit<InstantiateItemTemplateInput, "spaceId" | "templateId"> = {};
  const trimmedTitle = captured.title.trim();
  if (trimmedTitle) out.title = trimmedTitle;
  if (captured.priority && captured.priority !== "none") out.priority = captured.priority;
  if (captured.scheduledFor !== undefined && captured.scheduledFor !== null) {
    out.scheduledFor = captured.scheduledFor;
  }
  if (captured.startTime !== undefined && captured.startTime !== null) {
    out.startTime = captured.startTime;
  }
  if (captured.dueAt !== undefined && captured.dueAt !== null) out.dueAt = captured.dueAt;
  if (captured.estimatedMinutes !== undefined && captured.estimatedMinutes !== null) {
    out.estimatedMinutes = captured.estimatedMinutes;
  }
  if (captured.daySlot !== undefined && captured.daySlot !== null) out.daySlot = captured.daySlot;
  if (captured.repeatRule !== undefined && captured.repeatRule !== null) {
    out.repeatRule = captured.repeatRule;
  }
  if (captured.waitingOn !== undefined && captured.waitingOn !== null) {
    out.waitingOn = captured.waitingOn;
  }
  if (captured.waitingNote !== undefined && captured.waitingNote !== null) {
    out.waitingNote = captured.waitingNote;
  }
  if (captured.agentRef !== undefined && captured.agentRef !== null) {
    out.agentRef = captured.agentRef;
  }
  if (captured.labelIds && captured.labelIds.length > 0) out.labelIds = captured.labelIds;
  if (captured.meta && Object.keys(captured.meta).length > 0) out.meta = captured.meta;
  return out;
}
