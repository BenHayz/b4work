import type { Page, PageKind, PageSort, SpaceWithMeta } from "@b4work/contracts";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowDownUp, Calendar, FileText } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { api } from "../../lib/api.ts";
import { shortMoment } from "../../lib/date.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { pickableSpaces } from "../../lib/spaces.ts";
import { useSettled } from "../../lib/useSettled.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { QUIET_BUTTON } from "../../ui/buttonStyles.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Menu } from "../../ui/Menu.tsx";
import { SearchField } from "../../ui/SearchField.tsx";

const PAGE_SIZE = 50;

export interface PageFilter {
  search: string;
  kind: PageKind | undefined;
  /** `null` for the pages without a Space, `undefined` for all pages */
  spaceId: string | null | undefined;
  sort: PageSort;
}

export const ALL_PAGES: PageFilter = {
  search: "",
  kind: undefined,
  spaceId: undefined,
  sort: "updated",
};

const KINDS: { kind: PageKind | undefined; label: string }[] = [
  { kind: undefined, label: "All pages" },
  { kind: "doc", label: "Without daily logs" },
  { kind: "daily_log", label: "Only daily logs" },
];

const SORTS: { sort: PageSort; label: string }[] = [
  { sort: "updated", label: "Last changed" },
  { sort: "created", label: "Newest" },
  { sort: "title", label: "Title" },
];

/** The pages that match, and more of them on request. */
export function usePageList({ search, kind, spaceId, sort }: PageFilter) {
  const typed = search.trim();
  const settled = useSettled(typed);
  const params = { spaceId, kind, sort, q: typed && settled };
  const { data, isError, isFetchingNextPage, fetchNextPage, refetch } = useInfiniteQuery({
    queryKey: queryKeys.pagesList(JSON.stringify(params)),
    queryFn: ({ pageParam }) => api.listPages({ ...params, limit: PAGE_SIZE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: ({ hasMore }, all) => (hasMore ? all.length * PAGE_SIZE : undefined),
    placeholderData: keepPreviousData,
  });
  const pages = useMemo(() => {
    const all = data?.pages.flatMap((part) => part.pages) ?? [];
    // One that has moved down since the first part was loaded is in the second part too
    return [...new Map(all.map((page) => [page.id, page])).values()];
  }, [data]);
  const total = Math.max(data?.pages[0]?.total ?? 0, pages.length);
  return {
    pages,
    remaining: total - pages.length,
    isLoaded: data !== undefined,
    isError: isError && !data,
    isLoadingMore: isFetchingNextPage,
    loadMore: () => void fetchNextPage(),
    reload: () => refetch(),
  };
}

/** Finds a page. */
export function PageList(props: {
  list: ReturnType<typeof usePageList>;
  filter: PageFilter;
  onFilter: (filter: PageFilter) => void;
  /** To choose from, and to say where each page is. Without them, all pages are in one Space. */
  spaces?: readonly SpaceWithMeta[];
  openId: string | undefined;
}) {
  const { list, filter, onFilter, spaces, openId } = props;
  const listRef = useRef<HTMLUListElement | null>(null);

  // On a phone, the list comes back when someone closes a page, at the place where they left it
  const lastOpenId = useRef(openId);
  useEffect(() => {
    const closedId = lastOpenId.current;
    lastOpenId.current = openId;
    if (openId || !closedId) return;
    const rows = listRef.current?.querySelectorAll<HTMLElement>("[data-page]") ?? [];
    [...rows].find((row) => row.dataset.page === closedId)?.focus();
  }, [openId]);

  const space = spaces?.find((entry) => entry.space.id === filter.spaceId)?.space;
  const spaceName = filter.spaceId === null ? "No Space" : space?.name;
  const kind = filter.kind && KINDS.find((each) => each.kind === filter.kind)?.label;
  const isFiltered = Boolean(filter.search.trim() || filter.kind) || filter.spaceId !== undefined;
  const showOnly = (change: Partial<PageFilter>) => () => onFilter({ ...filter, ...change });

  return (
    <section aria-label="List of pages" className="flex min-h-0 flex-col gap-2">
      <div className="flex">
        <SearchField
          label="Search pages"
          placeholder="Search pages…"
          value={filter.search}
          onChange={(search) => onFilter({ ...filter, search })}
          fill
        />
      </div>
      <div className="flex items-center justify-between gap-2">
        <Menu
          tool
          label="Show"
          value={[spaceName, kind].filter(Boolean).join(", ") || "All pages"}
          groups={[
            {
              entries: KINDS.map(({ kind, label }) => ({
                label,
                checked: filter.kind === kind,
                onSelect: showOnly({ kind }),
              })),
            },
            {
              heading: "In",
              entries: spaces?.length
                ? [
                    {
                      label: "All Spaces",
                      checked: filter.spaceId === undefined,
                      onSelect: showOnly({ spaceId: undefined }),
                    },
                    {
                      label: "No Space",
                      checked: filter.spaceId === null,
                      onSelect: showOnly({ spaceId: null }),
                    },
                    ...pickableSpaces(spaces, filter.spaceId).map(
                      ({ space: { id, name, color, archivedAt } }) => ({
                        label: archivedAt ? `${name} (archived)` : name,
                        color,
                        checked: filter.spaceId === id,
                        onSelect: showOnly({ spaceId: id }),
                      }),
                    ),
                  ]
                : [],
            },
          ]}
        />
        <Menu
          tool
          label="Sort by"
          icon={ArrowDownUp}
          value={SORTS.find(({ sort }) => sort === filter.sort)?.label}
          groups={[
            {
              entries: SORTS.map(({ sort, label }) => ({
                label,
                checked: filter.sort === sort,
                onSelect: showOnly({ sort }),
              })),
            },
          ]}
        />
      </div>

      {list.isError ? (
        <LoadError message="Could not load the pages." onRetry={() => void list.reload()} />
      ) : list.pages.length === 0 ? (
        <p className="px-1.5 py-2 text-sm text-ink-secondary">
          {!list.isLoaded ? "Loading..." : isFiltered ? "No pages match." : "No pages yet."}
        </p>
      ) : (
        <div className={`${LIST_CARD} min-h-0 overflow-y-auto`}>
          <ul ref={listRef} className="divide-y divide-border-subtle">
            {list.pages.map((page) => (
              <li key={page.id}>
                <PageRow
                  page={page}
                  isOpen={page.id === openId}
                  moment={filter.sort === "created" ? page.createdAt : page.updatedAt}
                  spaceName={spaces?.find(({ space }) => space.id === page.spaceId)?.space.name}
                />
              </li>
            ))}
          </ul>
          {list.remaining > 0 && (
            <div className="flex justify-center p-1.5">
              <button
                type="button"
                disabled={list.isLoadingMore}
                onClick={list.loadMore}
                className={QUIET_BUTTON}
              >
                {list.isLoadingMore ? "Loading..." : `Show more (${list.remaining} left)`}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function PageRow(props: {
  page: Page;
  isOpen: boolean;
  moment: string;
  spaceName: string | undefined;
}) {
  const { page, isOpen } = props;
  const Icon = page.kind === "daily_log" ? Calendar : FileText;
  return (
    <Link
      to="."
      search={(before: Record<string, unknown>) => ({ ...before, page: page.id, find: undefined })}
      data-page={page.id}
      aria-current={isOpen ? "page" : undefined}
      className={`flex items-start gap-2.5 px-3 py-2.5 -outline-offset-2 ${
        isOpen
          ? "bg-surface-hover forced-colors:bg-[Highlight] forced-colors:text-[HighlightText] forced-colors:[&_span]:text-[HighlightText] forced-colors:[&_svg]:text-[HighlightText]"
          : "hover:bg-surface-hover/50"
      }`}
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0 text-ink-secondary" />
      <span className="min-w-0 flex-1">
        <span className="b4-bidi block truncate text-sm text-ink-primary">{page.title}</span>
        <span className="block truncate text-xs text-ink-secondary">
          {shortMoment(props.moment)}
          {props.spaceName && (
            <>
              {" "}
              · <Bidi className="b4-bidi">{props.spaceName}</Bidi>
            </>
          )}
        </span>
      </span>
    </Link>
  );
}
