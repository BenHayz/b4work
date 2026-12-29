import type { Item, ItemGroupCounts, SubtaskCount } from "@b4work/contracts";
import { type UseQueryResult, useQueries } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, type ListItemsParams } from "./api.ts";

const PAGE_SIZE = 200;

type ItemPage = Partial<Awaited<ReturnType<typeof api.listItems>>> & {
  items: Item[];
  total: number;
  hasMore: boolean;
  subtaskCounts?: Record<string, SubtaskCount>;
  activeBlockerCounts?: Record<string, number>;
  activeBlockingCounts?: Record<string, number>;
};

export interface GroupPageRequest {
  /** Identifies the group whose missing items are being loaded. */
  key: string;
  /** Optional filter narrowing the active Space query to this group; omit to load the next page. */
  filter?: Partial<ListItemsParams>;
}

interface ExtraGroup {
  key: string;
  filter: Partial<ListItemsParams>;
  /** Sequential pages fetched for this group (`0, PAGE_SIZE, 2 * PAGE_SIZE, ...`). */
  pages: number;
}

interface ExtraQuerySpec {
  key: string;
  filter: Partial<ListItemsParams>;
  page: number;
  isLastOfGroup: boolean;
  groupPages: number;
}

function mergePages(
  pages: UseQueryResult<ItemPage>[],
  mainCount: number,
  extraSpecs: readonly ExtraQuerySpec[],
) {
  // An item that moved between two requests can be on two pages
  const itemById = new Map<string, Item>();
  const subtaskCounts: Record<string, SubtaskCount> = {};
  const activeBlockerCounts: Record<string, number> = {};
  const activeBlockingCounts: Record<string, number> = {};
  for (const { data } of pages) {
    for (const item of data?.items ?? []) itemById.set(item.id, item);
    Object.assign(subtaskCounts, data?.subtaskCounts);
    Object.assign(activeBlockerCounts, data?.activeBlockerCounts);
    Object.assign(activeBlockingCounts, data?.activeBlockingCounts);
  }
  const mainPages = pages.slice(0, mainCount);
  const extraPages = pages.slice(mainCount);
  const seenIds = new Set<string>();
  let latest: ItemPage | undefined;
  let groupCounts: ItemGroupCounts | undefined;
  let openCount: number | undefined;
  let doneCount: number | undefined;
  let canceledCount: number | undefined;
  let hiddenCompletedCount: number | undefined;
  let hiddenCompletedByStatus: Record<string, number> | undefined;
  for (const { data } of mainPages) {
    if (data !== undefined) {
      latest = data;
      if (data.groupCounts !== undefined) groupCounts = data.groupCounts;
      if (data.openCount !== undefined) openCount = data.openCount;
      if (data.doneCount !== undefined) doneCount = data.doneCount;
      if (data.canceledCount !== undefined) canceledCount = data.canceledCount;
      if (data.hiddenCompletedCount !== undefined) hiddenCompletedCount = data.hiddenCompletedCount;
      if (data.hiddenCompletedByStatus !== undefined) {
        hiddenCompletedByStatus = data.hiddenCompletedByStatus;
      }
      for (const item of data.items) seenIds.add(item.id);
    }
  }
  const loadingGroupKeys = new Set<string>();
  const failedGroupRefetch = new Map<string, Array<() => Promise<unknown>>>();
  const advanceTokens: string[] = [];
  extraPages.forEach((query, idx) => {
    const spec = extraSpecs[idx];
    if (!spec) return;
    if (query.isLoading || (query.isError && query.isFetching)) {
      loadingGroupKeys.add(spec.key);
    }
    if (query.isError) {
      const list = failedGroupRefetch.get(spec.key) ?? [];
      list.push(query.refetch);
      failedGroupRefetch.set(spec.key, list);
    }
    if (spec.isLastOfGroup && !query.isLoading && !query.isError && query.data) {
      const { items, hasMore, total } = query.data;
      if (
        hasMore &&
        items.length === PAGE_SIZE &&
        spec.groupPages * PAGE_SIZE < total &&
        items.every((item) => seenIds.has(item.id))
      ) {
        advanceTokens.push(`${spec.key}\u0000${spec.groupPages}`);
        loadingGroupKeys.add(spec.key);
      }
    }
    for (const item of query.data?.items ?? []) seenIds.add(item.id);
  });
  const failedMainPages = mainPages.filter((page) => page.isError);
  const failedPages = pages.filter((page) => page.isError);
  const total = latest?.total ?? 0;
  const remaining =
    latest?.hasMore === false && failedMainPages.length === 0
      ? 0
      : Math.max(0, total - itemById.size);
  return {
    items: [...itemById.values()],
    total,
    openCount,
    doneCount,
    canceledCount,
    hiddenCompletedCount,
    hiddenCompletedByStatus,
    /** How many are not loaded yet. */
    remaining,
    groupCounts,
    subtaskCounts,
    activeBlockerCounts,
    activeBlockingCounts,
    isLoaded: mainPages[0]?.data !== undefined,
    isLoadingMore: mainPages.some(
      (page, idx) => idx > 0 && (page.isLoading || (page.isError && page.isFetching)),
    ),
    loadingGroupKeys,
    failedGroupRefetch,
    retryFailedMain:
      failedMainPages.length > 0
        ? () => Promise.all(failedMainPages.map((page) => page.refetch()))
        : null,
    advanceTokens,
    /** Set when a page could not be loaded. */
    retry:
      failedPages.length > 0 ? () => Promise.all(failedPages.map((page) => page.refetch())) : null,
  };
}

/**
 * The items that match `params`, one page after the other. `queryKey` starts with
 * `queryKeys.itemsPrefix`, so that live updates and quick edits reach every page.
 */
export function useItemPages(options: {
  queryKey: readonly unknown[];
  params: ListItemsParams;
  enabled: boolean;
  /** Optional custom page fetcher (e.g. `api.runSmartView`) instead of `api.listItems`. */
  fetchPage?: (page: { limit: number; offset: number }) => Promise<ItemPage>;
}) {
  const { params, enabled, fetchPage } = options;

  // Other items start with their first page again
  const shownKey = JSON.stringify([options.queryKey, params]);
  const [state, setState] = useState<{ shownKey: string; count: number; extras: ExtraGroup[] }>({
    shownKey,
    count: 1,
    extras: [],
  });
  const current = state.shownKey === shownKey ? state : { shownKey, count: 1, extras: [] };

  const extraSpecs: ExtraQuerySpec[] = current.extras.flatMap((group) =>
    Array.from({ length: group.pages }, (_, page) => ({
      key: group.key,
      filter: group.filter,
      page,
      isLastOfGroup: page === group.pages - 1,
      groupPages: group.pages,
    })),
  );

  const found = useQueries({
    queries: [
      ...Array.from({ length: current.count }, (_, page) => ({
        queryKey: [...options.queryKey, params, page],
        queryFn: () =>
          fetchPage
            ? fetchPage({ limit: PAGE_SIZE, offset: page * PAGE_SIZE })
            : api.listItems({
                ...params,
                ...(page > 0 ? { includeCounts: undefined } : {}),
                limit: PAGE_SIZE,
                offset: page * PAGE_SIZE,
              }),
        enabled,
      })),
      ...extraSpecs.map((spec) => ({
        queryKey: [...options.queryKey, params, "group", spec.key, spec.page],
        queryFn: () =>
          api.listItems({
            ...params,
            ...spec.filter,
            includeCounts: undefined,
            limit: PAGE_SIZE,
            offset: spec.page * PAGE_SIZE,
          }),
        enabled,
      })),
    ],
    combine: (pages) => mergePages(pages, current.count, extraSpecs),
  });

  // If a sequential group page only returned items already loaded on earlier pages, advance to the
  // next page automatically so the user does not have to click again for new items.
  const advanceKey = found.advanceTokens.join("\u0001");
  useEffect(() => {
    if (!advanceKey) return;
    const expectedByKey = new Map(
      advanceKey.split("\u0001").map((token) => {
        const [key = "", pages = "0"] = token.split("\u0000");
        return [key, Number(pages)] as const;
      }),
    );
    setState((prev) => {
      if (prev.shownKey !== shownKey) return prev;
      let changed = false;
      const extras = prev.extras.map((group) => {
        if (expectedByKey.get(group.key) !== group.pages) return group;
        changed = true;
        return { ...group, pages: group.pages + 1 };
      });
      return changed ? { ...prev, extras } : prev;
    });
  }, [advanceKey, shownKey]);

  const loadMore = () => {
    if (found.isLoadingMore) return;
    if (found.retryFailedMain) {
      void found.retryFailedMain();
      return;
    }
    setState((prev) => {
      const base = prev.shownKey === shownKey ? prev : { shownKey, count: 1, extras: [] };
      return { ...base, count: base.count + 1 };
    });
  };

  const loadGroupMore = (request: GroupPageRequest) => {
    if (!request.filter) {
      loadMore();
      return;
    }
    if (found.loadingGroupKeys.has(request.key)) return;
    const retryGroup = found.failedGroupRefetch.get(request.key);
    if (retryGroup) {
      void Promise.all(retryGroup.map((refetch) => refetch()));
      return;
    }
    const groupFilter = request.filter;
    setState((prev) => {
      const base = prev.shownKey === shownKey ? prev : { shownKey, count: 1, extras: [] };
      const existing = base.extras.find((group) => group.key === request.key);
      const extras = existing
        ? base.extras.map((group) =>
            group.key === request.key ? { ...group, pages: group.pages + 1 } : group,
          )
        : [...base.extras, { key: request.key, filter: groupFilter, pages: 1 }];
      return { ...base, extras };
    });
  };

  return {
    items: found.items,
    total: found.total,
    openCount: found.openCount,
    doneCount: found.doneCount,
    canceledCount: found.canceledCount,
    hiddenCompletedCount: found.hiddenCompletedCount,
    hiddenCompletedByStatus: found.hiddenCompletedByStatus,
    remaining: found.remaining,
    groupCounts: found.groupCounts,
    subtaskCounts: found.subtaskCounts,
    activeBlockerCounts: found.activeBlockerCounts,
    activeBlockingCounts: found.activeBlockingCounts,
    isLoaded: found.isLoaded,
    isLoadingMore: found.isLoadingMore,
    loadingGroupKeys: found.loadingGroupKeys,
    retry: found.retry,
    loadMore,
    loadGroupMore,
  };
}
