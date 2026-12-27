import type { Item } from "@b4work/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import type { SavedText, TextStore } from "../lib/textDraft.ts";
import { invalidateWorkspaceItemQueries, queueItemText } from "../lib/useItemMutations.ts";

export const textOf = ({ title, description, version }: Item): SavedText => ({
  title,
  contentMd: description,
  version,
});

/** Loads and saves the title and the notes of an item. */
export function itemStore(id: string, queryClient: QueryClient): TextStore {
  async function save(
    text: Parameters<typeof queueItemText>[2],
    batchId: string | undefined,
  ): Promise<SavedText> {
    const { item } = await queueItemText(queryClient, id, text, { batchId });
    invalidateWorkspaceItemQueries(queryClient);
    return textOf(item);
  }
  return {
    load: async () => {
      const detail = await api.getItem(id);
      queryClient.setQueryData(queryKeys.item(id), detail);
      return textOf(detail.item);
    },
    saveText: (description, { expectedVersion, batchId }) =>
      save({ description, expectedVersion }, batchId),
    maxTitleLength: 240,
    // Nobody brings two titles together line by line, so the last one counts
    saveTitle: (title, { batchId }) => save({ title }, batchId),
  };
}
