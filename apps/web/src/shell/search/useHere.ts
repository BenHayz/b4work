import type { BootstrapPayload, Space } from "@b4work/contracts";
import { useRouterState } from "@tanstack/react-router";
import { useTodayDateKey } from "../../lib/date.ts";
import { isAt } from "../../lib/places.ts";

/** What the page behind the search window shows. Something new belongs there, too. */
export interface Here {
  space?: Space;
  /** A day that isn't over yet. */
  dateKey?: string;
  /** The items and pages that are open already. */
  openIds: string[];
}

export function useHere({ spaces }: Pick<BootstrapPayload, "spaces">): Here {
  const todayKey = useTodayDateKey();
  const { pathname, search } = useRouterState({ select: ({ location }) => location });
  const { item, page, date } = search as { item?: string; page?: string; date?: string };
  return {
    space: spaces.find(({ space }) => isAt(pathname, { path: `/s/${space.slug}` }))?.space,
    dateKey: pathname === "/today" ? (date && date > todayKey ? date : todayKey) : undefined,
    openIds: [item, page].filter((id) => id !== undefined),
  };
}
