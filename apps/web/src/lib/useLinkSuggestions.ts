import type { BootstrapPayload, SpaceWithMeta } from "@b4work/contracts";
import { normalizeWikiTarget } from "@b4work/contracts/wikiLinks";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api.ts";
import { queryKeys } from "./queryKeys.ts";
import { useSettled } from "./useSettled.ts";

/** Signs that mean something in a link to a page, so a title with them cannot be linked. */
const UNLINKABLE_RE = /[#|[\]]/;

export type LinkSuggestion =
  | {
      kind: "page";
      key: string;
      id: string;
      title: string;
      spaceName?: string;
    }
  | {
      kind: "item";
      key: string;
      id: string;
      title: string;
      spaceName?: string;
      done: boolean;
    }
  | {
      kind: "new_page";
      key: string;
      title: string;
    };

export interface LinkSuggestionConfig {
  canLinkPages: boolean;
  canLinkItems: boolean;
  currentPageId?: string;
  currentItemId?: string;
  spaceId?: string | null;
  spaces?: readonly SpaceWithMeta[];
}

/** Resolves Space display names from props or the React Query bootstrap cache. */
export function useSpaceNameMap(spaces?: readonly SpaceWithMeta[]): ReadonlyMap<string, string> {
  const queryClient = useQueryClient();
  const list =
    spaces ??
    queryClient
      .getQueriesData<BootstrapPayload>({ queryKey: queryKeys.bootstrapPrefix })
      .find(([, data]) => Boolean(data?.spaces))?.[1]?.spaces ??
    [];
  return new Map(list.map(({ space }) => [space.id, space.name]));
}

/**
 * Searches both pages and items for an active `[[` query, ranking closer title matches,
 * same-Space matches, and open items first.
 */
export function useLinkSuggestions(
  rawQuery: string,
  config: LinkSuggestionConfig,
): { suggestions: LinkSuggestion[]; empty?: string } {
  const { canLinkPages, canLinkItems, currentPageId, currentItemId, spaceId, spaces } = config;
  const title = rawQuery.trim();
  const settled = useSettled(title, 120);
  const spaceNames = useSpaceNameMap(spaces);

  const pageQuery = useQuery({
    queryKey: queryKeys.pagesList(`suggest:${settled}`),
    queryFn: () => api.listPages({ q: settled, limit: 12 }),
    enabled: canLinkPages,
  });

  const itemQuery = useQuery({
    queryKey: [...queryKeys.itemsPrefix, "suggest", settled],
    queryFn: () =>
      api.listItems({
        ...(settled ? { titleContains: settled } : {}),
        includeCompleted: true,
        openFirst: true,
        limit: 12,
      }),
    enabled: canLinkItems,
  });

  const wanted = normalizeWikiTarget(title);
  /** How well a title fits: it is the same, it starts the same, it has the words in it. */
  const distance = (name: string) => {
    if (!wanted) return 1;
    const found = normalizeWikiTarget(name).indexOf(wanted);
    if (found < 0) return 3;
    return found > 0 ? 2 : name.length === title.length ? 0 : 1;
  };

  // Results for what was typed a moment ago would only confuse
  const foundPages = canLinkPages && settled === title ? (pageQuery.data?.pages ?? []) : [];
  const foundItems = canLinkItems && settled === title ? (itemQuery.data?.items ?? []) : [];

  const linkablePages = foundPages
    .filter((page) => page.id !== currentPageId && !UNLINKABLE_RE.test(page.title))
    .sort(
      (a, b) =>
        distance(a.title) - distance(b.title) ||
        Number(b.spaceId === spaceId) - Number(a.spaceId === spaceId),
    );

  const linkableItems = foundItems
    .filter((item) => item.id !== currentItemId)
    .sort(
      (a, b) =>
        distance(a.title) - distance(b.title) ||
        Number(Boolean(a.completedAt)) - Number(Boolean(b.completedAt)) ||
        Number(b.spaceId === spaceId) - Number(a.spaceId === spaceId),
    );

  const suggestions: LinkSuggestion[] = [];

  if (canLinkPages && !canLinkItems) {
    for (const page of linkablePages.slice(0, 8)) {
      suggestions.push({
        kind: "page",
        key: page.id,
        id: page.id,
        title: page.title,
      });
    }
  } else {
    const pageCandidates = linkablePages.slice(0, canLinkItems ? 6 : 8).map((page) => ({
      entry: {
        kind: "page" as const,
        key: `page:${page.id}`,
        id: page.id,
        title: page.title,
        spaceName: page.spaceId ? spaceNames.get(page.spaceId) : undefined,
      },
      dist: distance(page.title),
      sameSpace: page.spaceId === spaceId,
      done: false,
      isItem: false,
    }));
    const itemCandidates = linkableItems.slice(0, canLinkPages ? 6 : 8).map((item) => ({
      entry: {
        kind: "item" as const,
        key: `item:${item.id}`,
        id: item.id,
        title: item.title,
        spaceName: item.spaceId ? spaceNames.get(item.spaceId) : undefined,
        done: Boolean(item.completedAt),
      },
      dist: distance(item.title),
      sameSpace: item.spaceId === spaceId,
      done: Boolean(item.completedAt),
      isItem: true,
    }));

    const combined = [...pageCandidates, ...itemCandidates]
      .sort(
        (a, b) =>
          a.dist - b.dist ||
          Number(a.done) - Number(b.done) ||
          Number(b.sameSpace) - Number(a.sameSpace) ||
          Number(a.isItem) - Number(b.isItem),
      )
      .slice(0, 10);

    for (const candidate of combined) suggestions.push(candidate.entry);
  }

  const isNewPage =
    canLinkPages &&
    wanted &&
    !linkablePages.some((page) => normalizeWikiTarget(page.title) === wanted);
  if (isNewPage && settled === title && pageQuery.isSuccess) {
    suggestions.push({ kind: "new_page", key: "new", title });
  }

  const empty = wanted
    ? undefined
    : canLinkPages && canLinkItems
      ? "Type the title of a page or item"
      : canLinkPages
        ? "Type the title of a page"
        : "Type the title of an item";

  return { suggestions, empty };
}
