import type { Page } from "@b4work/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { ApiError, api } from "../../lib/api.ts";
import { createClientBatchId } from "../../lib/batchId.ts";
import { keepPage, lastEditQuery } from "../../lib/pages.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import type { TextStore } from "../../lib/textDraft.ts";
import { pushToast } from "../../lib/toast.tsx";
import type { useOfferUndo } from "../../lib/useUndoableChange.ts";

/** A link ends at these, so a title with one of them can't be linked to. */
const NOT_IN_LINKS = /[[\]|#]/;

/** Loads and saves a page. Links to it follow when it gets another title. */
export function pageStore(
  id: string,
  queryClient: QueryClient,
  offerUndo: ReturnType<typeof useOfferUndo>,
): TextStore {
  const keep = (page: Page): Page => {
    // The user did this, and doesn't have to wait until the server says so
    queryClient.setQueryData(
      lastEditQuery(id).queryKey,
      (last) =>
        last && {
          ...last,
          actorType: "user" as const,
          actorId: "local",
          createdAt: page.updatedAt,
        },
    );
    return keepPage(queryClient, page);
  };
  const handleSaveError = (error: unknown): never => {
    if (error instanceof ApiError && error.status === 404) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.page(id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.trashPrefix });
    }
    throw error;
  };
  return {
    load: async () => keepPage(queryClient, (await api.getPage(id)).page),

    saveText: async (contentMd, { batchId, ...options }) => {
      try {
        const { page } = await api.updatePage(id, { contentMd, ...options }, { batchId });
        void queryClient.invalidateQueries({ queryKey: queryKeys.itemBacklinksPrefix });
        return keep(page);
      } catch (error) {
        return handleSaveError(error);
      }
    },

    maxTitleLength: 200,

    saveTitle: async (title, { batchId, ...options }) => {
      try {
        const canLink = !NOT_IN_LINKS.test(title);
        const lost = canLink ? [] : (await api.getPageBacklinks(id)).backlinks;
        const renaming = batchId ?? createClientBatchId();
        const saved = await api.updatePage(
          id,
          { title, refactorWikiLinks: canLink, ...options },
          { batchId: renaming },
        );
        // The sidebar has it too, if it is pinned
        void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
        const {
          refactoredPages = 0,
          refactoredItems = 0,
          refactoredComments = 0,
          refactoredTemplates = 0,
          refactoredInstructions = 0,
        } = saved;
        const places =
          refactoredPages +
          refactoredItems +
          refactoredComments +
          refactoredTemplates +
          refactoredInstructions;
        if (places > 0 && !batchId) {
          const where = places === 1 ? "one place" : `${places} places`;
          offerUndo(`Renamed, and updated the links to it in ${where}`, renaming, { topic: id });
        }
        if (lost.length > 0) {
          pushToast({
            tone: "info",
            topic: id,
            message:
              "Links to this page still have its old title, because links can't have [, ], | or #.",
          });
        }
        return keep(saved.page);
      } catch (error) {
        return handleSaveError(error);
      }
    },
  };
}
