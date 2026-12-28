import {
  inferItemLinkKind,
  MAX_ITEM_LINK_TITLE_LEN,
  shortAddress,
} from "@b4work/contracts/itemLinks";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type DragEvent, useRef, useState } from "react";
import { api } from "./api.ts";
import { createClientBatchId } from "./batchId.ts";
import { hasDraggedUrl, readDroppedUrl } from "./droppedLink.ts";
import { isModalOrDialogOpen, isTextEditableElement } from "./shortcutState.ts";
import { invalidateWorkspaceItemQueries } from "./useItemMutations.ts";
import { useOfferUndo } from "./useUndoableChange.ts";

/**
 * Turns Today, Intake, or a Space list into a drop target for web links dragged from a browser.
 * Leaves text editors, inputs, modals, and local file drops untouched.
 */
export function useLinkDrop(options: {
  enabled?: boolean;
  spaceId?: string | null;
  scheduledFor?: string;
  /** Human phrase used in the drop banner and toast, e.g. "to Intake", "for today", "to Garden". */
  placeLabel: string;
  onOpenItem: (itemId: string) => void;
}) {
  const { enabled = true, spaceId = null, scheduledFor, placeLabel, onOpenItem } = options;
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  const [isDraggingLink, setIsDraggingLink] = useState(false);
  const depthRef = useRef(0);

  const add = useMutation({
    mutationFn: (vars: { title: string; url: string; batchId: string }) => {
      const linkTitle = shortAddress(vars.url).slice(0, MAX_ITEM_LINK_TITLE_LEN);
      return api.createItem(
        {
          type: spaceId || scheduledFor ? "task" : "intake",
          title: vars.title,
          spaceId,
          ...(scheduledFor ? { scheduledFor } : {}),
          meta: {
            links: [
              {
                id: createClientBatchId(),
                url: vars.url,
                title: linkTitle,
                kind: inferItemLinkKind(vars.url),
              },
            ],
          },
        },
        { batchId: vars.batchId },
      );
    },
    onSuccess: ({ item }, { batchId }) => {
      invalidateWorkspaceItemQueries(queryClient);
      offerUndo(`Added "${item.title}" ${placeLabel}`, batchId, {
        next: { label: "Open", run: () => onOpenItem(item.id) },
      });
    },
  });

  function shouldHandle(event: DragEvent): boolean {
    if (!enabled || isModalOrDialogOpen()) return false;
    if (isTextEditableElement(event.target)) return false;
    return hasDraggedUrl(event.dataTransfer);
  }

  return {
    isDraggingLink,
    dropProps: {
      onDragEnter(event: DragEvent) {
        if (!shouldHandle(event)) return;
        event.preventDefault();
        depthRef.current += 1;
        setIsDraggingLink(true);
      },
      onDragOver(event: DragEvent) {
        if (!shouldHandle(event)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
        if (!isDraggingLink) setIsDraggingLink(true);
      },
      onDragLeave() {
        if (depthRef.current <= 0) return;
        depthRef.current -= 1;
        if (depthRef.current === 0) setIsDraggingLink(false);
      },
      onDrop(event: DragEvent) {
        depthRef.current = 0;
        setIsDraggingLink(false);
        if (!enabled || isModalOrDialogOpen() || isTextEditableElement(event.target)) return;
        const dropped = readDroppedUrl(event.dataTransfer);
        if (!dropped) return;
        event.preventDefault();
        const title = dropped.title ?? shortAddress(dropped.url);
        add.mutate({ title, url: dropped.url, batchId: createClientBatchId() });
      },
    },
  };
}
