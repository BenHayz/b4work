import type { Item, Space, SpaceWithMeta } from "@b4work/contracts";
import type { Dispatch, SetStateAction } from "react";
import type { ParsedQuickCapture } from "../../lib/quickParse.ts";
import type { ItemActions } from "../../lib/useItemActions.ts";
import type { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import type { SpaceFiltersController } from "../board/useSpaceFilters.ts";

/** An item that someone is writing on a day. */
export interface Draft {
  dateKey: string;
  text: string;
}

/** What every part of the calendar needs to know. */
export interface CalendarContext {
  todayKey: string;
  actions: ItemActions;
  index: ReturnType<typeof useWorkspaceIndex>;
  /** Set where all items are in the same Space, so that nobody needs to hear which one. */
  hidesSpaces: boolean;
  /** Whether each day has a page of its own. */
  hasDayPages: boolean;
  /** Whether the timer is free. */
  canFocus: boolean;
  /** Optional planned daily capacity in minutes (e.g. 360 for 6h), or null when unset. */
  dailyCapacityMinutes: number | null;
  adding: {
    draft: Draft | null;
    setDraft: Dispatch<SetStateAction<Draft | null>>;
    /** Where new items go, if they don't say it themselves. */
    entry: SpaceWithMeta | null;
    filtering?: SpaceFiltersController;
    read: (text: string, forSpaceId?: string, defaultDateKey?: string) => ParsedQuickCapture;
    /** Whether the calendar shows the items of this Space right now. */
    shows: (spaceId: string | null) => boolean;
  };
  onOpenItem: (itemId: string) => void;
}

/** The Space of an item, where it is worth telling. */
export function spaceOf(item: Item, context: CalendarContext): Space | undefined {
  if (context.hidesSpaces) return undefined;
  return context.index.spaceById.get(item.spaceId ?? "")?.space;
}
