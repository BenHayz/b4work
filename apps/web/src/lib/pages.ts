import type { Page } from "@b4work/contracts";
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { api } from "./api.ts";
import { queryKeys } from "./queryKeys.ts";

/** What a page is called until someone gives it a title. */
export const UNTITLED = "Untitled";

/** Who has changed the title or the text of a page last, and when. */
export function lastEditQuery(pageId: string) {
  return queryOptions({
    queryKey: queryKeys.pageLastEdit(pageId),
    queryFn: async () => (await api.listPageRevisions(pageId, 1)).revisions[0] ?? null,
  });
}

/** Remembers a page as the server has just given it. */
export function keepPage(queryClient: QueryClient, page: Page): Page {
  // An answer that is still on its way can be older than this
  void queryClient.cancelQueries({ queryKey: queryKeys.page(page.id) });
  queryClient.setQueryData(queryKeys.page(page.id), { page });
  return page;
}
