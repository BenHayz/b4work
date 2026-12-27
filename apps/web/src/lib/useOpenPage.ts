import type { EffectiveModuleState, Item, Page, SpaceWithMeta } from "@b4work/contracts";
import { normalizeWikiTarget } from "@b4work/contracts/wikiLinks";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { api } from "./api.ts";
import { queryKeys } from "./queryKeys.ts";
import { useToast } from "./toast.tsx";

type OpenByTitleResult = { kind: "page"; page: Page } | { kind: "ask"; title: string; item: Item };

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
  const { tabSpaceId, onOpenItem, onReplaceWikiLink } = props;
  const { modules, spaces } = props.bootstrap;
  const [pageOrItem, setPageOrItem] = useState<{ title: string; item: Item } | null>(null);

  const openPage = useCallback(
    (page: { id: string; spaceId: string | null }, options?: { find?: string }): void => {
      const find = options?.find?.trim() || undefined;
      const pagesOnEverywhere = modules.some(
        (m) => m.manifest.id === "pages" && m.globalMode === "enabled" && m.effectiveEnabled,
      );
      if (pagesOnEverywhere && (page.spaceId === null || page.spaceId !== tabSpaceId)) {
        void navigate({ to: "/pages", search: find ? { page: page.id, find } : { page: page.id } });
        return;
      }
      const space = spaces.find((s) => s.space.id === page.spaceId);
      if (space?.modules.some((m) => m.manifest.id === "pages" && m.effectiveEnabled)) {
        void navigate({
          to: "/s/$slug",
          params: { slug: space.space.slug },
          search: find ? { view: "pages", page: page.id, find } : { view: "pages", page: page.id },
        });
        return;
      }
      toast.push({ tone: "info", message: "Pages is off where that page lives." });
    },
    [modules, spaces, tabSpaceId, navigate, toast],
  );

  const createPageNow = async (title: string): Promise<Page> => {
    const { page } = await api.createPage({
      title,
      spaceId: props.spaceId,
      kind: "doc",
      contentMd: "",
    });
    void queryClient.invalidateQueries({ queryKey: queryKeys.pagesPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.pageBacklinksPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    return page;
  };

  /** Opens the page a `[[Title]]` link names; asks if an item with that title already exists. */
  const openPageByTitle = useMutation({
    scope: { id: "open-page" }, // One after the other, so that two clicks don't make two pages
    mutationFn: async (rawTitle: string): Promise<OpenByTitleResult> => {
      const title = rawTitle.trim();
      const wanted = normalizeWikiTarget(title);
      const { pages } = await api.listPages({ q: title, limit: 50 });
      const named = pages.filter((p) => normalizeWikiTarget(p.title) === wanted);
      const existing = named.find((p) => p.spaceId === props.spaceId) ?? named[0];
      if (existing) return { kind: "page", page: existing };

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

      return { kind: "page", page: await createPageNow(title) };
    },
    onSuccess: (result) => {
      if (result.kind === "page") openPage(result.page);
      else setPageOrItem({ title: result.title, item: result.item });
    },
  });

  const makePageAnyway = useMutation({
    scope: { id: "open-page" },
    mutationFn: (title: string) => createPageNow(title),
    onSuccess: (page) => {
      setPageOrItem(null);
      openPage(page);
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

  return {
    openPage,
    openPageByTitle,
    pageOrItem,
    isMakingPage: makePageAnyway.isPending,
    confirmMakePage,
    confirmLinkItem,
    closePageOrItem,
  };
}
