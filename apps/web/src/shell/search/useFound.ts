import type { BootstrapPayload } from "@b4work/contracts";
import { parseSearchQuery } from "@b4work/contracts/searchQuery";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { api } from "../../lib/api.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { isModuleOnAnywhere } from "../../lib/modules.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useSettled } from "../../lib/useSettled.ts";

/** What someone sets with the buttons below the text. The same words in the text win over them. */
export interface Filters {
  type: "all" | "item" | "page" | "habit";
  isOpenOnly: boolean;
  /** Only what is in the Space whose page is open. */
  isHereOnly: boolean;
}

export const NO_FILTERS: Filters = { type: "all", isOpenOnly: false, isHereOnly: false };

export const hasFilters = ({ type, isOpenOnly, isHereOnly }: Filters): boolean =>
  type !== "all" || isOpenOnly || isHereOnly;

/** Reads what someone typed into the search, such as "paint in:garden is:open". */
export function useReadSearch(bootstrap: BootstrapPayload) {
  return useMemo(() => {
    const spaces = bootstrap.spaces.map(({ space }) => space);
    const options = {
      allowAgent: isModuleOnAnywhere(bootstrap, "agents"),
      allowPages: isModuleOnAnywhere(bootstrap, "pages"),
      allowHabits: isModuleOnAnywhere(bootstrap, "habits"),
    };
    return (typed: string) => parseSearchQuery(typed, spaces, bootstrap.labels, options);
  }, [bootstrap]);
}

/**
 * The items and pages with the words that someone typed. While they type, this keeps what it found
 * last, so that the list doesn't come and go with every letter.
 */
export function useFound(props: {
  bootstrap: BootstrapPayload;
  typed: string;
  filters: Filters;
  /** The Space whose page is open. */
  spaceId?: string;
  limit: number;
}) {
  const { filters, limit } = props;
  const todayKey = useTodayDateKey();
  const readSearch = useReadSearch(props.bootstrap);
  const settled = useSettled(props.typed, 120);
  const {
    textQuery,
    hasFilters: hasTypedFilters,
    chips: _chips,
    ...typedFilters
  } = readSearch(settled);
  const options = {
    limit,
    includeArchived: true,
    date: todayKey,
    entityType: filters.type === "all" ? undefined : filters.type,
    status: filters.isOpenOnly ? ("open" as const) : undefined,
    spaceId: filters.isHereOnly ? props.spaceId : undefined,
    ...typedFilters,
  };
  const isTooLong = textQuery.length > 200;
  const query = useQuery({
    queryKey: queryKeys.search(textQuery, options),
    queryFn: () => api.search(textQuery, options),
    enabled: !isTooLong && (textQuery !== "" || hasTypedFilters || hasFilters(filters)),
    placeholderData: keepPreviousData,
  });
  return {
    results: isTooLong ? [] : query.data?.results,
    /** Whether something else can still come for what is in the field now. */
    isSearching: !isTooLong && (settled !== props.typed || query.isFetching),
    error: isTooLong ? null : query.error,
    retry: () => void query.refetch(),
  };
}
