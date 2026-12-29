import type { EffectiveModuleState, Item, Page, SpaceWithMeta } from "@b4work/contracts";
import { normalizeWikiTarget, parseWikiTarget } from "@b4work/contracts/wikiLinks";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { api } from "./api.ts";
import { createClientBatchId } from "./batchId.ts";
import { queryKeys } from "./queryKeys.ts";
import { useToast } from "./toast.tsx";
import { useOfferUndo } from "./useUndoableChange.ts";

type OpenByTitleResult =
  | { kind: "noop" }
  | { kind: "page"; page: Page; heading?: string }
  | { kind: "created"; page: Page; batchId: string }
  | { kind: "choose"; title: string; heading?: string; pages: Page[] }
  | { kind: "ask"; title: string; item: Item };

/** Opens a page where the user can see it: on the Pages screen, or in the tab of its Space. */
export function useOpenPage(props: {
  bootstrap: { modules: readonly EffectiveModuleState[]; spaces: readonly SpaceWithMeta[] };
  /** Where a new page goes, and which page wins when several have the same title. */
  spaceId: string | null;
  /** The Space whose tab is open right now. Its pages open there. */
  tabSpaceId?: string;
  /** When given, clicking `[[Title]]` where only an item exists asks before creating a page. */
  onOpenItem?: (itemId: string) => void;
  /** Replaces `[[Title]]` with `[Item](b4work://item/<id>)` in the source text when linking to the item. */
  onReplaceWikiLink?: (targetTitle: string, item: Item) => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const offerUndo = useOfferUndo();
  const { tabSpaceId, onOpenItem, onReplaceWikiLink } = props;
  const { modules, spaces } = props.bootstrap;
  const [pageOrItem, setPageOrItem] = useState<{ title: string; item: Item } | null>(null);
  const [ambiguousPages, setAmbiguousPages] = useState<{
    title: string;
    heading?: string;
    pages: Page[];
  } | null>(null);

  const openPage = useCallback(
    (
      page: { id: string; spaceId: string | null },
      options?: { find?: string; heading?: string },
    ): void => {
      const find = options?.find?.trim() || undefined;
      const heading = options?.heading?.trim() || undefined;
      const search = {
        page: page.id,
        ...(find ? { find } : {}),
        ...(heading ? { heading } : {}),
      };
      const pagesOnEverywhere = modules.some(
        (m) => m.manifest.id === "pages" && m.globalMode === "enabled" && m.effectiveEnabled,
      );
      if (pagesOnEverywhere && (page.spaceId === null || page.spaceId !== tabSpaceId)) {
        void navigate({ to: "/pages", search });
        return;
      }
      const space = spaces.find((s) => s.space.id === page.spaceId);
      if (space?.modules.some((m) => m.manifest.id === "pages" && m.effectiveEnabled)) {
        void navigate({
          to: "/s/$slug",
          params: { slug: space.space.slug },
          search: { view: "pages", ...search },
        });
        return;
      }
      toast.push({ tone: "info", message: "Pages is off where that page lives." });
    },
    [modules, spaces, tabSpaceId, navigate, toast],
  );

  const createPageNow = async (title: string): Promise<{ page: Page; batchId: string }> => {
    const batchId = createClientBatchId();
    const { page } = await api.createPage(
      {
        title,
        spaceId: props.spaceId,
        kind: "doc",
        contentMd: "",
      },
      { batchId },
    );
    void queryClient.invalidateQueries({ queryKey: queryKeys.pagesPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.pageBacklinksPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    return { page, batchId };
  };

  /** Opens the page a `[[Title]]` or `[[Title#Heading]]` link names; asks on duplicates or matching items. */
  const openPageByTitle = useMutation({
    scope: { id: "open-page" }, // One after the other, so that two clicks don't make two pages
    mutationFn: async (rawTarget: string): Promise<OpenByTitleResult> => {
      const parsed = parseWikiTarget(rawTarget);
      const title = parsed.title;
      const heading = parsed.heading ?? undefined;
      if (!title) return { kind: "noop" };
      const wanted = normalizeWikiTarget(title);
      const { pages } = await api.listPages({
        titleExact: title,
        preferSpaceId: props.spaceId,
        limit: 50,
      });
      const named = pages.filter((p) => normalizeWikiTarget(p.title) === wanted);
      if (named.length === 1 && named[0]) {
        return { kind: "page", page: named[0], heading };
      }
      if (named.length > 1) {
        const inSameSpace = named.filter((p) => p.spaceId === props.spaceId);
        if (inSameSpace.length === 1 && inSameSpace[0]) {
          return { kind: "page", page: inSameSpace[0], heading };
        }
        const archivedSpaceIds = new Set(
          spaces.filter((s) => s.space.archivedAt !== null).map((s) => s.space.id),
        );
        const inActiveSpaces = named.filter(
          (p) => p.spaceId === null || !archivedSpaceIds.has(p.spaceId),
        );
        if (inActiveSpaces.length === 1 && inActiveSpaces[0]) {
          return { kind: "page", page: inActiveSpaces[0], heading };
        }
        return {
          kind: "choose",
          title,
          heading,
          pages: inActiveSpaces.length > 1 ? inActiveSpaces : named,
        };
      }

      if (onOpenItem) {
        const { items } = await api.listItems({
          titleContains: title,
          includeCompleted: true,
          limit: 20,
        });
        const matchedItems = items.filter((item) => normalizeWikiTarget(item.title) === wanted);
        const matched =
          matchedItems.find((item) => item.spaceId === props.spaceId) ?? matchedItems[0];
        if (matched) return { kind: "ask", title, item: matched };
      }

      const created = await createPageNow(title);
      return { kind: "created", page: created.page, batchId: created.batchId };
    },
    onSuccess: (result) => {
      if (result.kind === "page") {
        openPage(result.page, { heading: result.heading });
      } else if (result.kind === "created") {
        openPage(result.page);
        offerUndo(`Made the page “${result.page.title}”`, result.batchId);
      } else if (result.kind === "choose") {
        setAmbiguousPages({
          title: result.title,
          heading: result.heading,
          pages: result.pages,
        });
      } else if (result.kind === "ask") {
        setPageOrItem({ title: result.title, item: result.item });
      }
    },
  });

  const makePageAnyway = useMutation({
    scope: { id: "open-page" },
    mutationFn: (title: string) => createPageNow(title),
    onSuccess: ({ page, batchId }) => {
      setPageOrItem(null);
      openPage(page);
      offerUndo(`Made the page “${page.title}”`, batchId);
    },
  });

  const confirmMakePage = () => {
    if (pageOrItem && !makePageAnyway.isPending) makePageAnyway.mutate(pageOrItem.title);
  };

  const confirmLinkItem = () => {
    if (!pageOrItem) return;
    const { title, item } = pageOrItem;
    setPageOrItem(null);
    onReplaceWikiLink?.(title, item);
    onOpenItem?.(item.id);
  };

  const closePageOrItem = () => setPageOrItem(null);

  const chooseAmbiguousPage = (page: Page) => {
    const heading = ambiguousPages?.heading;
    setAmbiguousPages(null);
    openPage(page, { heading });
  };

  const closeAmbiguousPages = () => setAmbiguousPages(null);

  return {
    openPage,
    openPageByTitle,
    pageOrItem,
    isMakingPage: makePageAnyway.isPending,
    confirmMakePage,
    confirmLinkItem,
    closePageOrItem,
    ambiguousPages,
    chooseAmbiguousPage,
    closeAmbiguousPages,
  };
}
