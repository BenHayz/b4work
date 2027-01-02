import type { EffectiveModuleState, Page, PinnedEntry, SpaceWithMeta } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { Calendar, ChevronLeft, Network, Plus } from "lucide-react";
import { type MouseEvent, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { lazyRetry } from "../../lib/lazyRetry.tsx";
import { keepPage, UNTITLED } from "../../lib/pages.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useOpenPage } from "../../lib/useOpenPage.ts";
import { PRIMARY_BUTTON, SECONDARY_BUTTON, TOOL_BUTTON } from "../../ui/buttonStyles.ts";
import { ErrorBoundary } from "../../ui/ErrorBoundary.tsx";
import type { ModuleRouteProps } from "../types.ts";
import { ALL_PAGES, PageList, usePageList } from "./PageList.tsx";
import { PagePane } from "./PagePane.tsx";

const LazyPageGraph = lazyRetry(() =>
  import("./PageGraph.tsx").then((m) => ({ default: m.PageGraph })),
);

/** The list of pages and one of them: next to each other, or one at a time where there is no room. */
export function PagesScreen(props: {
  modules: readonly EffectiveModuleState[];
  spaces: readonly SpaceWithMeta[];
  pins: readonly PinnedEntry[];
  /** Shows only the pages of this Space, in its tab */
  spaceId?: string;
  onOpenItem: (itemId: string) => void;
}) {
  const { modules, spaces, spaceId } = props;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { page: openId, find, heading } = useSearch({ from: "__root__" });
  const todayKey = useTodayDateKey();
  const [filter, setFilter] = useState(ALL_PAGES);
  const [isGraphOpen, setIsGraphOpen] = useState(false);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const inSpace = spaceId ?? filter.spaceId;
  const list = usePageList({ ...filter, spaceId: inSpace });
  const { openPage } = useOpenPage({
    bootstrap: { modules, spaces },
    spaceId: inSpace ?? null,
    tabSpaceId: spaceId,
  });

  /** The address says which page is open, so "Back" leads to the one before it. */
  const show = useCallback(
    (page: string | undefined, { replace = false } = {}) =>
      navigate({
        to: ".",
        replace,
        resetScroll: !replace,
        search: (before: Record<string, unknown>) => ({
          ...before,
          page,
          find: undefined,
          heading: undefined,
        }),
      }),
    [navigate],
  );

  const clearFind = useCallback(
    () =>
      void navigate({
        to: ".",
        replace: true,
        resetScroll: false,
        search: (before: Record<string, unknown>) => ({ ...before, find: undefined }),
      }),
    [navigate],
  );

  const clearHeading = useCallback(
    () =>
      void navigate({
        to: ".",
        replace: true,
        resetScroll: false,
        search: (before: Record<string, unknown>) => ({ ...before, heading: undefined }),
      }),
    [navigate],
  );
  // With room for both, a page is always open
  const firstId = list.pages[0]?.id;
  useEffect(() => {
    if (openId || !firstId || !paneRef.current?.offsetWidth) return;
    void show(firstId, { replace: true });
  }, [openId, firstId, show]);

  const startingRef = useRef(false);
  const recentUntitledRef = useRef<{ id: string; at: number } | null>(null);
  const start = useMutation({
    mutationFn: ({
      make,
    }: {
      from: string | undefined;
      isUntitled?: boolean;
      make: () => Promise<{ page: Page }>;
    }) => make(),
    onSuccess: async ({ page }, vars) => {
      if (vars.isUntitled) {
        recentUntitledRef.current = { id: page.id, at: Date.now() };
      }
      keepPage(queryClient, page);
      setFilter(({ spaceId, sort }) => ({ ...ALL_PAGES, spaceId, sort })); // The list has it too
      void queryClient.invalidateQueries({ queryKey: queryKeys.pagesListPrefix });
      await show(page.id);
    },
    onSettled: () => {
      startingRef.current = false;
    },
  });
  const startPage = (event?: MouseEvent<HTMLButtonElement>) => {
    if (startingRef.current || start.isPending) return;
    if (event && event.detail > 1) return;
    const recent = recentUntitledRef.current;
    if (recent && Date.now() - recent.at < 800) {
      const cached = queryClient.getQueryData<{ page: Page }>(queryKeys.page(recent.id))?.page;
      if (cached && cached.title === UNTITLED && cached.contentMd === "") {
        return;
      }
    }
    startingRef.current = true;
    start.mutate({
      from: openId,
      isUntitled: true,
      make: () => api.createPage({ title: UNTITLED, contentMd: "", spaceId: inSpace ?? null }),
    });
  };
  const startLog = (event?: MouseEvent<HTMLButtonElement>) => {
    if (startingRef.current || start.isPending) return;
    if (event && event.detail > 1) return;
    startingRef.current = true;
    start.mutate({
      from: openId,
      make: () => api.upsertDailyLog({ dateKey: todayKey, spaceId: inSpace ?? null }),
    });
  };

  /** The next page takes the place of one that is gone, or the list does. */
  async function showNext(goneId: string) {
    const others = list.pages.filter(({ id }) => id !== goneId);
    const at = list.pages.findIndex(({ id }) => id === goneId);
    const next = others[Math.min(at, others.length - 1)];
    await list.reload();
    await show(paneRef.current?.offsetWidth ? next?.id : undefined, { replace: true });
  }

  const isFiltered = Boolean(filter.search.trim() || filter.kind) || filter.spaceId !== undefined;
  const isUnused = !openId && list.isLoaded && list.pages.length === 0 && !isFiltered;
  const startButtons = (
    <>
      <button
        type="button"
        disabled={start.isPending}
        onClick={startLog}
        className={SECONDARY_BUTTON}
      >
        <Calendar className="h-3.5 w-3.5" />
        Today's log
      </button>
      <button
        type="button"
        disabled={start.isPending}
        onClick={startPage}
        className={PRIMARY_BUTTON}
      >
        <Plus className="h-3.5 w-3.5" />
        New page
      </button>
    </>
  );

  return (
    <div className="@container mx-auto max-w-6xl space-y-4">
      {!(spaceId && isUnused) && (
        <div
          className={`flex flex-wrap items-center justify-end gap-2 ${openId ? "@max-3xl:hidden" : ""}`}
        >
          {!spaceId && <h1 className="mr-auto text-xl font-semibold text-ink-primary">Pages</h1>}
          {!isUnused && (
            <>
              <button
                type="button"
                aria-label="How pages are linked"
                title="How pages are linked"
                onPointerEnter={() => void LazyPageGraph.preload().catch(() => {})}
                onFocus={() => void LazyPageGraph.preload().catch(() => {})}
                onClick={() => setIsGraphOpen(true)}
                className={TOOL_BUTTON}
              >
                <Network className="h-4 w-4" />
              </button>
              {startButtons}
            </>
          )}
        </div>
      )}

      {openId && (
        <Link
          to="."
          search={(before: Record<string, unknown>) => ({
            ...before,
            page: undefined,
            find: undefined,
            heading: undefined,
          })}
          activeOptions={{ explicitUndefined: true }}
          className={`${TOOL_BUTTON} -ml-1.5 @3xl:hidden`}
        >
          <ChevronLeft className="h-4 w-4" />
          All pages
        </Link>
      )}

      {isUnused ? (
        <div className="space-y-4 rounded-lg border border-border-subtle bg-surface-elevated p-6 text-sm text-ink-secondary sm:p-10">
          <p className="max-w-prose">
            Pages are for what needs more room than an item: notes, plans, decisions. They can link
            to each other and to your items, and your agents can read and write them too.
          </p>
          <div className="flex flex-wrap gap-2">{startButtons}</div>
        </div>
      ) : (
        <div className="@3xl:grid @3xl:grid-cols-[16rem_minmax(0,1fr)] @3xl:items-start @3xl:gap-6 @5xl:grid-cols-[19rem_minmax(0,1fr)]">
          <div
            className={`flex flex-col @3xl:sticky @3xl:top-0 @3xl:max-h-[calc(100dvh-7rem)] ${
              openId ? "@max-3xl:hidden" : ""
            }`}
          >
            <PageList
              list={list}
              filter={filter}
              onFilter={setFilter}
              spaces={spaceId ? undefined : spaces.filter(hasPages)}
              openId={openId}
            />
          </div>
          <div
            ref={paneRef}
            // What someone types right after "New page" must not end up in the page before it
            inert={start.isPending && start.variables.from === openId}
            className={openId ? "" : "@max-3xl:hidden"}
          >
            {openId ? (
              <ErrorBoundary
                key={openId}
                label="this page"
                message="Something went wrong while showing this page. You can try again or choose another page."
              >
                <PagePane
                  id={openId}
                  find={find}
                  onFindConsumed={clearFind}
                  heading={heading}
                  onHeadingConsumed={clearHeading}
                  modules={modules}
                  spaces={spaces}
                  pins={props.pins}
                  tabSpaceId={spaceId}
                  onOpenItem={props.onOpenItem}
                  onDeleted={showNext}
                />
              </ErrorBoundary>
            ) : (
              <p className="p-6 text-center text-sm text-ink-secondary">
                {list.isLoaded ? "Choose a page to read it." : "Loading..."}
              </p>
            )}
          </div>
        </div>
      )}

      {isGraphOpen && (
        <Suspense fallback={null}>
          <LazyPageGraph
            spaceId={spaceId}
            openId={openId}
            onOpenPage={openPage}
            onClose={() => setIsGraphOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}

const hasPages = ({ modules }: SpaceWithMeta) =>
  modules.some(({ manifest, effectiveEnabled }) => manifest.id === "pages" && effectiveEnabled);

export default function PagesView({ bootstrap, onOpenItem }: ModuleRouteProps) {
  const { modules, spaces, pins } = bootstrap;
  return (
    <PagesScreen modules={modules} spaces={spaces} pins={pins ?? []} onOpenItem={onOpenItem} />
  );
}
