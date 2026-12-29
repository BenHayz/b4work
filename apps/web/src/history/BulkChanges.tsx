import type {
  ActorType,
  BatchEventEntry,
  BatchUndoSkippedItem,
  UndoBatchPreview,
} from "@b4work/contracts";
import { actorName } from "@b4work/contracts/agents";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronDown, ChevronRight, RotateCcw, RotateCw } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import {
  describeBatchUndoOutcome,
  describeBatchUndoPreviewLine,
  LARGE_BATCH_UNDO_THRESHOLD,
  normalizeUndoBatchResponse,
} from "../lib/batchUndoText.ts";
import { formatMoment } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useToast } from "../lib/toast.tsx";
import { useSafeUndo } from "../lib/useItemMutations.ts";
import { Bidi, BidiSentence } from "../ui/BidiText.tsx";
import { QUIET_BUTTON } from "../ui/buttonStyles.ts";
import { LoadError } from "../ui/LoadError.tsx";
import { LIST_CARD } from "../ui/listStyles.ts";
import { MarkdownPreview } from "../ui/MarkdownPreview.tsx";
import { FieldChanges, NewTag, RedactedTag, UndoneTag } from "./parts.tsx";

const MAX_LISTED = 20;
const MAX_FIELDS = 6;

/** The latest changes that were made in one go, of everybody or only of agents. */
export function useBulkChanges(filter: { actorType?: ActorType; spaceId?: string } = {}) {
  return useQuery({
    queryKey: [...queryKeys.batches(filter.actorType), filter.spaceId ?? "all"],
    queryFn: () => api.listBatches({ limit: 20, ...filter }),
  });
}

/** Changes that belong together, to undo together. */
export function BulkChanges(props: {
  onOpenItem?: (itemId: string) => void;
  onOpenPage?: (pageId: string, spaceId?: string | null) => void;
}) {
  return (
    <div className="space-y-4">
      <p className="text-sm text-ink-secondary">
        Changes made in one go, such as an import, a bulk edit or an agent's work. Each can be
        undone as a whole.
      </p>
      <BulkChangeList
        found={useBulkChanges()}
        empty="There are none yet."
        onOpenItem={props.onOpenItem}
        onOpenPage={props.onOpenPage}
      />
    </div>
  );
}

export function BulkChangeList(props: {
  found: ReturnType<typeof useBulkChanges>;
  empty: string;
  /** Turns the changes of items into links. */
  onOpenItem?: (itemId: string) => void;
  /** Opens a page (for page changes or kept user-edited pages). */
  onOpenPage?: (pageId: string, spaceId?: string | null) => void;
  /** ISO timestamp of the user's previous visit; batches newer than this are marked New. */
  newSince?: string | null;
}) {
  const { data, isError, refetch } = props.found;
  const queryClient = useQueryClient();
  const toast = useToast();
  const safeUndo = useSafeUndo();
  const [confirmPreviews, setConfirmPreviews] = useState<Record<string, UndoBatchPreview>>({});
  const [expandedDetails, setExpandedDetails] = useState<Record<string, boolean>>({});
  const [expandedAll, setExpandedAll] = useState<Record<string, boolean>>({});

  const openEntity = (item: BatchUndoSkippedItem): (() => void) | undefined => {
    if (item.entityType === "item" && props.onOpenItem) {
      return () => props.onOpenItem?.(item.id);
    }
    if (item.entityType === "page" && props.onOpenPage) {
      return () => props.onOpenPage?.(item.id, item.spaceId);
    }
    return undefined;
  };

  const previewMutation = useMutation({
    mutationFn: (batchId: string) => api.previewUndoBatch(batchId),
    onSuccess: ({ preview }, batchId) => {
      setConfirmPreviews((prev) => ({ ...prev, [batchId]: preview }));
    },
  });

  const undo = useMutation({
    mutationFn: ({
      batchId,
      forceDeleteIds,
    }: {
      batchId: string;
      forceDeleteIds?: readonly string[];
    }) =>
      forceDeleteIds?.length ? api.undoBatch(batchId, { forceDeleteIds }) : api.undoBatch(batchId),
    onSuccess: (res, { batchId }) => {
      setConfirmPreviews((prev) => {
        if (!(batchId in prev)) return prev;
        const next = { ...prev };
        delete next[batchId];
        return next;
      });
      void queryClient.invalidateQueries();
      const norm = normalizeUndoBatchResponse(res);
      const message = describeBatchUndoOutcome(res);
      const redoAction = () =>
        norm.undoBatchId ? safeUndo.redoUndoBatch(norm.undoBatchId) : safeUndo.redoBatch(batchId);

      if (norm.keptCreated.length > 0) {
        const ids = norm.keptCreated.map((k) => k.id);
        toast.push({
          tone: "info",
          message,
          actionLabel: "Delete it too",
          onAction: () => undo.mutate({ batchId, forceDeleteIds: ids }),
          ...(norm.undoneCount > 0
            ? { secondaryActionLabel: "Redo", onSecondaryAction: redoAction }
            : {}),
        });
        return;
      }

      const firstSkipped = norm.skipped[0];
      const openSkipped = firstSkipped ? openEntity(firstSkipped) : undefined;
      toast.push({
        tone: "info",
        message,
        ...(norm.undoneCount > 0 ? { actionLabel: "Redo", onAction: redoAction } : {}),
        ...(openSkipped && firstSkipped
          ? {
              secondaryActionLabel: `Open “${firstSkipped.title}”`,
              onSecondaryAction: openSkipped,
            }
          : {}),
      });
    },
  });

  const redo = useMutation({
    mutationFn: (batchId: string) => api.redoBatch(batchId),
    onSuccess: ({ events }, batchId) => {
      void queryClient.invalidateQueries();
      toast.push({
        tone: "success",
        message: `Redid ${countOf(events.length, "change")}`,
        actionLabel: "Undo",
        onAction: () => safeUndo.undoBatch(batchId),
      });
    },
  });

  const undoSingle = useMutation({
    mutationFn: (eventId: string) => api.undoEvent(eventId),
    onSuccess: ({ event, keptCount }) => {
      void queryClient.invalidateQueries();
      const kept = `${countOf(keptCount, "other thing")} changed again since then, and ${
        keptCount === 1 ? "stays" : "stay"
      } that way.`;
      toast.push({
        tone: "info",
        message: keptCount > 0 ? `${event.summary}. ${kept}` : event.summary,
        actionLabel: event.summary.startsWith("Redid:") ? "Undo" : "Redo",
        onAction: () => safeUndo.undoEvent(event.id),
      });
    },
  });

  const busy =
    undo.isPending || redo.isPending || previewMutation.isPending || undoSingle.isPending;

  if (isError) {
    return <LoadError message="Could not load the changes." onRetry={() => void refetch()} />;
  }
  if (!data) return <p className="text-sm text-ink-secondary">Loading the changes...</p>;
  if (data.batches.length === 0) return <p className="text-sm text-ink-secondary">{props.empty}</p>;

  const newSince = props.newSince ?? null;
  const newCount = newSince
    ? data.batches.filter((batch) => batch.lastCreatedAt > newSince).length
    : 0;

  return (
    <div className="space-y-2">
      {newCount > 0 && (
        <p className="text-xs text-ink-secondary">{newCount} new since your last visit</p>
      )}
      <ul className={LIST_CARD}>
        {data.batches.map((batch) => {
          const confirmed = confirmPreviews[batch.batchId];
          const preview = confirmed ?? batch.undoPreview;
          const keptCount = preview ? preview.skipped.length + preview.keptCreated.length : 0;
          const isPartial = Boolean(preview && (keptCount > 0 || preview.alreadyRevertedCount > 0));
          const effectiveUndoable = preview ? preview.undoableCount : batch.undoableCount;
          const totalScope = preview ? preview.totalCount : batch.undoableCount;
          const showPreviewBlock = Boolean(preview && (isPartial || confirmed));

          const entityEvents = batch.events.filter(
            (ev) => ev.entityType !== "proposal" && !ev.action.startsWith("proposal."),
          );
          const displayEvents = entityEvents.length > 0 ? entityEvents : batch.events;
          const isSingleChange =
            (displayEvents.length === 1 && batch.undoableCount <= 1 && batch.redoableCount <= 1) ||
            (displayEvents.length === 0 && batch.eventCount === 1);
          const singleEvent =
            isSingleChange && displayEvents.length === 1 ? displayEvents[0] : undefined;
          const changeCount = batch.eventsTruncated
            ? batch.eventCount
            : displayEvents.length > 0
              ? displayEvents.length
              : batch.eventCount;
          const isNew = Boolean(newSince && batch.lastCreatedAt > newSince);

          const undoButtonLabel =
            isPartial && effectiveUndoable < totalScope
              ? `Undo ${effectiveUndoable} of ${totalScope}`
              : confirmed
                ? `Undo ${countOf(effectiveUndoable, "change")}`
                : isSingleChange || effectiveUndoable === 1
                  ? "Undo"
                  : "Undo all";

          const redoButtonLabel =
            isPartial && batch.redoableCount < changeCount
              ? `Redo ${batch.redoableCount}`
              : isSingleChange || batch.redoableCount === 1
                ? "Redo"
                : "Redo all";

          const isDetailsOpen = Boolean(expandedDetails[batch.batchId]);
          const showAll = Boolean(expandedAll[batch.batchId]);
          const visibleEvents = showAll ? displayEvents : displayEvents.slice(0, MAX_LISTED);

          const handleUndoClick = () => {
            if (!isPartial && !confirmed && effectiveUndoable >= LARGE_BATCH_UNDO_THRESHOLD) {
              previewMutation.mutate(batch.batchId);
              return;
            }
            undo.mutate({ batchId: batch.batchId });
          };

          return (
            <li
              key={batch.batchId}
              className={`space-y-2 px-4 py-3 ${
                isNew ? "border-l-2 border-l-accent forced-colors:border-l-[Highlight]" : ""
              }`}
            >
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-sm break-words text-ink-primary">
                    <ChangeText
                      // One change says it all. The summary of several belongs to no single item.
                      event={singleEvent}
                      text={batch.summary}
                      onOpenItem={props.onOpenItem}
                      onOpenPage={props.onOpenPage}
                    />
                    {singleEvent?.parentTitle && (
                      <span className="text-ink-secondary">
                        {" "}
                        · <Bidi className="b4-bidi">{singleEvent.parentTitle}</Bidi>
                      </span>
                    )}
                    {isNew && <NewTag />}
                    {batch.isFullyUndone && <UndoneTag />}
                    {singleEvent?.redacted && <RedactedTag />}
                  </p>
                  {singleEvent?.changes && singleEvent.changes.length > 0 && (
                    <FieldChanges changes={singleEvent.changes} max={MAX_FIELDS} />
                  )}
                  <p className="text-xs break-words text-ink-muted">
                    {actorName(batch)} · {countOf(changeCount, "change")} ·{" "}
                    {formatMoment(batch.lastCreatedAt)} ·{" "}
                    <Link
                      to="/activity"
                      search={
                        batch.threadId ? { thread: batch.threadId } : { batch: batch.batchId }
                      }
                      className="text-ink-secondary underline decoration-dotted underline-offset-2 hover:text-ink-primary hover:decoration-solid focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {batch.threadId ? "History of this chat" : "Open in History"}
                    </Link>
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap justify-end gap-2">
                  {effectiveUndoable > 0 && (
                    <button
                      type="button"
                      aria-label={`${undoButtonLabel}: ${batch.summary}`}
                      disabled={busy}
                      onClick={handleUndoClick}
                      className={QUIET_BUTTON}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      {undoButtonLabel}
                    </button>
                  )}
                  {confirmed && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        setConfirmPreviews((prev) => {
                          const next = { ...prev };
                          delete next[batch.batchId];
                          return next;
                        })
                      }
                      className={QUIET_BUTTON}
                    >
                      Cancel
                    </button>
                  )}
                  {batch.redoableCount > 0 && (
                    <button
                      type="button"
                      aria-label={`${redoButtonLabel}: ${batch.summary}`}
                      disabled={busy}
                      onClick={() => redo.mutate(batch.batchId)}
                      className={QUIET_BUTTON}
                    >
                      <RotateCw className="h-3.5 w-3.5" />
                      {redoButtonLabel}
                    </button>
                  )}
                </div>
              </div>

              {showPreviewBlock && preview && (
                <div className="space-y-1 rounded-md border border-border-subtle bg-surface-base/60 px-3 py-2 text-xs text-ink-secondary">
                  <p className="font-medium text-ink-primary">
                    {describeBatchUndoPreviewLine(preview)}
                  </p>
                  {preview.skipped.map((item) => (
                    <KeptItemLine
                      key={`skip:${item.entityType}:${item.id}`}
                      item={item}
                      onOpen={openEntity(item)}
                    />
                  ))}
                  {preview.keptCreated.map((item) => (
                    <KeptItemLine
                      key={`kept:${item.entityType}:${item.id}`}
                      item={item}
                      onOpen={openEntity(item)}
                      actionLabel="Delete it too"
                      disabled={busy}
                      onAction={() =>
                        undo.mutate({ batchId: batch.batchId, forceDeleteIds: [item.id] })
                      }
                    />
                  ))}
                </div>
              )}

              {batch.comments && batch.comments.length > 0 && (
                <div className="space-y-2">
                  {batch.comments.map((comment) => (
                    <div
                      key={comment.commentId}
                      className="space-y-1 rounded-md border border-border-subtle bg-surface-base/60 px-3 py-2 text-xs"
                    >
                      <div className="flex flex-wrap items-baseline gap-x-1.5 text-ink-muted">
                        <span>Note on</span>
                        {props.onOpenItem ? (
                          <button
                            type="button"
                            onClick={() => props.onOpenItem?.(comment.itemId)}
                            className="min-w-0 text-left font-medium break-words text-ink-primary underline decoration-dotted underline-offset-2 hover:decoration-solid"
                          >
                            <Bidi className="b4-bidi">{comment.itemTitle}</Bidi>
                          </button>
                        ) : (
                          <span className="min-w-0 font-medium break-words text-ink-primary">
                            <Bidi className="b4-bidi">{comment.itemTitle}</Bidi>
                          </span>
                        )}
                      </div>
                      <MarkdownPreview
                        markdown={comment.body}
                        linkRemoteImages
                        onOpenItem={props.onOpenItem}
                        className="text-xs text-ink-primary"
                      />
                    </div>
                  ))}
                </div>
              )}

              {displayEvents.length > 1 && (
                <div className="text-xs text-ink-secondary">
                  <button
                    type="button"
                    aria-expanded={isDetailsOpen}
                    onClick={() =>
                      setExpandedDetails((prev) => ({
                        ...prev,
                        [batch.batchId]: !prev[batch.batchId],
                      }))
                    }
                    className="inline-flex w-fit cursor-pointer items-center gap-1 rounded hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    {isDetailsOpen ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    )}
                    <span>Show the changes</span>
                  </button>
                  {isDetailsOpen && (
                    <>
                      <ul className="mt-2 divide-y divide-border-subtle rounded-md border border-border-subtle bg-surface-base/40">
                        {visibleEvents.map((event) => {
                          const canUndoEvent = event.undoable && !event.isUndone && !event.redacted;
                          const canRedoEvent = Boolean(
                            event.isUndone && event.undoEventId && !event.redacted,
                          );
                          return (
                            <li
                              key={event.id}
                              className="flex items-start justify-between gap-3 px-3 py-2"
                            >
                              <div className="min-w-0 flex-1 space-y-1">
                                <p
                                  className={`text-xs break-words ${
                                    event.redacted ? "text-ink-secondary" : "text-ink-primary"
                                  }`}
                                >
                                  <ChangeText
                                    event={event}
                                    text={event.summary}
                                    onOpenItem={props.onOpenItem}
                                    onOpenPage={props.onOpenPage}
                                  />
                                  {event.parentTitle && (
                                    <span className="text-ink-secondary">
                                      {" "}
                                      · <Bidi className="b4-bidi">{event.parentTitle}</Bidi>
                                    </span>
                                  )}
                                  {event.isUndone && <UndoneTag />}
                                  {event.redacted && <RedactedTag />}
                                </p>
                                {event.changes && event.changes.length > 0 && (
                                  <FieldChanges changes={event.changes} max={MAX_FIELDS} />
                                )}
                              </div>
                              {(canUndoEvent || canRedoEvent) && (
                                <div className="shrink-0">
                                  {canUndoEvent ? (
                                    <button
                                      type="button"
                                      aria-label={`Undo: ${event.summary}`}
                                      disabled={busy}
                                      onClick={() => undoSingle.mutate(event.id)}
                                      className={QUIET_BUTTON}
                                    >
                                      <RotateCcw className="h-3.5 w-3.5" />
                                      Undo
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      aria-label={`Redo: ${event.summary}`}
                                      disabled={busy}
                                      onClick={() => undoSingle.mutate(event.undoEventId as string)}
                                      className={QUIET_BUTTON}
                                    >
                                      <RotateCw className="h-3.5 w-3.5" />
                                      Redo
                                    </button>
                                  )}
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                      {displayEvents.length > MAX_LISTED && (
                        <div className="mt-2 flex flex-wrap items-center gap-3">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedAll((prev) => ({
                                ...prev,
                                [batch.batchId]: !prev[batch.batchId],
                              }))
                            }
                            className={QUIET_BUTTON}
                          >
                            {showAll
                              ? "Show fewer"
                              : batch.eventsTruncated
                                ? `Show first ${displayEvents.length} of ${batch.eventCount} changes`
                                : `Show all ${displayEvents.length} changes`}
                          </button>
                          {showAll && batch.eventsTruncated && (
                            <span className="text-xs text-ink-muted">
                              Open in History to see all {batch.eventCount} changes.
                            </span>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function KeptItemLine(props: {
  item: BatchUndoSkippedItem;
  onOpen?: () => void;
  actionLabel?: string;
  onAction?: () => void;
  disabled?: boolean;
}) {
  const { item, onOpen, actionLabel, onAction, disabled } = props;
  const quoted = `“${item.title}”`;
  const idx = item.reason.indexOf(quoted);
  const content =
    onOpen && idx !== -1 ? (
      <>
        <BidiSentence text={item.reason.slice(0, idx)} />
        <button
          type="button"
          onClick={onOpen}
          className="font-medium text-ink-primary underline decoration-border-strong underline-offset-2 hover:text-accent"
        >
          “<Bidi>{item.title}</Bidi>”
        </button>
        <BidiSentence text={item.reason.slice(idx + quoted.length)} />
      </>
    ) : (
      <BidiSentence text={item.reason} />
    );

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="min-w-0 flex-1 break-words">{content}</p>
      {actionLabel && onAction && (
        <button
          type="button"
          disabled={disabled}
          onClick={onAction}
          className="shrink-0 rounded border border-border-strong px-2 py-0.5 text-xs font-medium text-ink-primary hover:bg-surface-hover disabled:opacity-50"
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
}

function ChangeText(props: {
  event?: BatchEventEntry;
  text: string;
  onOpenItem?: (itemId: string) => void;
  onOpenPage?: (pageId: string, spaceId?: string | null) => void;
}) {
  const { event, text, onOpenItem, onOpenPage } = props;
  const isDeleted = Boolean(event?.action.endsWith(".deleted"));
  const targetItemId =
    event?.entityType === "item" && !isDeleted
      ? event.entityId
      : event?.entityType === "comment" &&
          !isDeleted &&
          typeof event.patchAfter?.itemId === "string"
        ? event.patchAfter.itemId
        : null;
  if (onOpenItem && targetItemId) {
    return (
      <button
        type="button"
        onClick={() => onOpenItem(targetItemId)}
        className="text-left break-words hover:underline"
      >
        <BidiSentence text={text} />
      </button>
    );
  }
  const targetPageId = event?.entityType === "page" && !isDeleted ? event.entityId : null;
  if (onOpenPage && targetPageId) {
    const pageSpaceId =
      event?.spaceId !== undefined
        ? event.spaceId
        : typeof event?.patchAfter?.spaceId === "string"
          ? event.patchAfter.spaceId
          : null;
    return (
      <button
        type="button"
        onClick={() => onOpenPage(targetPageId, pageSpaceId)}
        className="text-left break-words hover:underline"
      >
        <BidiSentence text={text} />
      </button>
    );
  }
  return <BidiSentence text={text} />;
}
