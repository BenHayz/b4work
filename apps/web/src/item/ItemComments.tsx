import type {
  Item,
  ItemComment,
  ItemCommentKind,
  ItemTimelineEntry,
  SpaceWithMeta,
} from "@b4work/contracts";
import {
  actorName,
  canEditComment,
  readOpenQuestions,
  T3_REFUSED_PREFIX,
  T3_SOON_PREFIX,
  T3_WAITING_PREFIX,
} from "@b4work/contracts/agents";
import { findWords, hasWords, searchWords } from "@b4work/contracts/searchWords";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { History, Pencil, X } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { BackupNotice, type BackupNoticeInfo } from "../history/BackupNotice.tsx";
import { FieldChanges, RedactedTag, UndoneTag } from "../history/parts.tsx";
import { ApiError, api } from "../lib/api.ts";
import { useWarnBeforeUnload } from "../lib/beforeUnload.ts";
import { formatMoment, shortMoment } from "../lib/date.ts";
import { isItemOpen } from "../lib/items.ts";
import { type Clash, mergeTexts } from "../lib/mergeTexts.ts";
import { shortcutLabel } from "../lib/platform.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useAddFiles } from "../lib/useAddFiles.ts";
import { mainHandback } from "../lib/useReply.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { MAX_COMMENT_LENGTH, useWriting } from "../lib/useWriting.ts";
import { AddFilesButton } from "../ui/AddFilesButton.tsx";
import { AnswerButtons, QuestionAnswerButtons } from "../ui/AnswerButtons.tsx";
import { AutoGrowTextarea } from "../ui/AutoGrowTextarea.tsx";
import { BidiSentence } from "../ui/BidiText.tsx";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON, TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { Badge } from "../ui/ItemBadges.tsx";
import { LengthNotice } from "../ui/LengthNotice.tsx";
import { LoadError } from "../ui/LoadError.tsx";
import { MarkdownPreview } from "../ui/MarkdownPreview.tsx";
import { githubSenseUrl, ReplyButtons, replyHint } from "../ui/ReplyForm.tsx";
import { Section } from "../ui/Section.tsx";
import { useTextareaLinkSuggestions } from "../ui/TextareaLinkSuggestions.tsx";
import { WriteForm } from "../ui/WriteForm.tsx";

const COMMENTS_PAGE_SIZE = 100;
const EVENTS_PAGE_SIZE = 50;
const MAX_FIND_AUTO_PAGES = 50;

/** Ordinary comments need no name. */
const KINDS: Partial<
  Record<ItemCommentKind, { name: string; tone: "amber" | "emerald" | "indigo" | "plain" }>
> = {
  question: { name: "Question", tone: "amber" },
  answer: { name: "Reply", tone: "plain" },
  handoff: { name: "Hand-off", tone: "indigo" },
  approved: { name: "Approved", tone: "emerald" },
};

type TimelineEventEntry = Extract<ItemTimelineEntry, { entryType: "event" }>;

interface CommentsProps {
  item: Item;
  spaces?: readonly SpaceWithMeta[];
  find?: string;
  onFindConsumed?: () => void;
  agentsOn: boolean;
  /** Its agent works in a chat that B4Work can write to. */
  hasChat: boolean;
  /** Where someone writes, so that the panel can lead there. */
  boxRef: RefObject<HTMLTextAreaElement | null>;
  /** Someone has checked what an agent handed in, and it's good. */
  onAccept: () => void;
  onOpenItem: (itemId: string) => void;
  onOpenPage?: (title: string) => void;
}

/** What people and agents say about an item, and everything else that has happened to it. */
export function ItemComments(props: CommentsProps) {
  const { item, find } = props;
  const queryClient = useQueryClient();
  const [prevItemId, setPrevItemId] = useState(item.id);
  const [showsHistory, setShowsHistory] = useState(false);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [entryToRedact, setEntryToRedact] = useState<TimelineEventEntry | null>(null);
  const [backupNotice, setBackupNotice] = useState<BackupNoticeInfo | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);

  if (prevItemId !== item.id) {
    setPrevItemId(item.id);
    if (showsHistory) setShowsHistory(false);
    if (editingCommentId !== null) setEditingCommentId(null);
    if (entryToRedact !== null) setEntryToRedact(null);
    if (highlightedId !== null) setHighlightedId(null);
  }

  const commentsQuery = useInfiniteQuery({
    queryKey: [...queryKeys.itemTimeline(item.id), "pages"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api.getItemTimeline(
        item.id,
        pageParam
          ? { commentLimit: COMMENTS_PAGE_SIZE, commentsBefore: pageParam, eventLimit: 0 }
          : { commentLimit: COMMENTS_PAGE_SIZE, eventLimit: EVENTS_PAGE_SIZE },
      ),
    getNextPageParam: (lastPage) =>
      lastPage.hasMoreComments ? lastPage.comments[0]?.id : undefined,
  });

  const eventsQuery = useInfiniteQuery({
    queryKey: [...queryKeys.itemTimeline(item.id), "events"],
    enabled: showsHistory,
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) =>
      api.getItemTimeline(item.id, {
        commentLimit: 0,
        eventLimit: EVENTS_PAGE_SIZE,
        ...(pageParam !== undefined ? { eventsBefore: pageParam } : {}),
      }),
    getNextPageParam: (lastPage) => {
      if (!lastPage.hasMoreEvents) return undefined;
      const firstEvent = lastPage.entries.find((e) => e.entryType === "event");
      return firstEvent?.seq;
    },
  });

  const allComments = useMemo(() => {
    const pages = commentsQuery.data?.pages;
    if (!pages) return [];
    const seen = new Set<string>();
    const merged: ItemComment[] = [];
    for (let i = pages.length - 1; i >= 0; i -= 1) {
      for (const comment of pages[i]?.comments ?? []) {
        if (seen.has(comment.id)) continue;
        seen.add(comment.id);
        merged.push(comment);
      }
    }
    return merged;
  }, [commentsQuery.data?.pages]);

  const allEvents = useMemo(() => {
    if (!showsHistory) return [];
    const pages =
      eventsQuery.data?.pages ??
      (commentsQuery.data?.pages[0] ? [commentsQuery.data.pages[0]] : []);
    const seen = new Set<string>();
    const merged: TimelineEventEntry[] = [];
    for (let i = pages.length - 1; i >= 0; i -= 1) {
      for (const entry of pages[i]?.entries ?? []) {
        if (entry.entryType !== "event" || seen.has(entry.id)) continue;
        seen.add(entry.id);
        merged.push(entry);
      }
    }
    return merged;
  }, [showsHistory, eventsQuery.data?.pages, commentsQuery.data?.pages]);

  const entries = useMemo(() => {
    const commentEntries: Array<Extract<ItemTimelineEntry, { entryType: "comment" }>> =
      allComments.map((comment) => ({
        entryType: "comment",
        id: comment.id,
        createdAt: comment.createdAt,
        actorType: comment.actorType,
        actorId: comment.actorId,
        threadId: comment.threadId,
        comment,
      }));
    if (!showsHistory || allEvents.length === 0) return commentEntries;

    const indexed: Array<{ entry: ItemTimelineEntry; order: number }> = [
      ...allEvents.map((entry, idx) => ({ entry, order: idx })),
      ...commentEntries.map((entry, idx) => ({ entry, order: idx })),
    ];
    indexed.sort((a, b) => {
      if (a.entry.createdAt !== b.entry.createdAt) {
        return a.entry.createdAt < b.entry.createdAt ? -1 : 1;
      }
      const rankA = a.entry.entryType === "event" ? 0 : 1;
      const rankB = b.entry.entryType === "event" ? 0 : 1;
      if (rankA !== rankB) return rankA - rankB;
      return a.order - b.order;
    });
    return indexed.map((x) => x.entry);
  }, [allComments, allEvents, showsHistory]);

  const commentCount = commentsQuery.data?.pages[0]?.commentCount;
  const hasMoreComments = Boolean(commentsQuery.hasNextPage);
  const remainingComments =
    commentCount !== undefined ? Math.max(0, commentCount - allComments.length) : 0;
  const hasMoreEvents =
    showsHistory &&
    (eventsQuery.data
      ? Boolean(eventsQuery.hasNextPage)
      : Boolean(commentsQuery.data?.pages[0]?.hasMoreEvents));

  const redact = useMutation({
    mutationFn: (eventId: string) => api.redactEvent(eventId),
    meta: { showsOwnError: true },
    onSuccess: (result) => {
      setEntryToRedact(null);
      void queryClient.invalidateQueries();
      setBackupNotice({
        id: result.event.id,
        lead: `Removed details from history (${result.event.summary}).`,
        localBackups: result.localBackups,
        offsiteBackupDir: result.offsiteBackupDir,
      });
    },
  });

  const matchedCommentId = useMemo(() => {
    const query = find?.trim();
    if (!query || allComments.length === 0) return null;
    const words = searchWords(query);
    if (words.length === 0) {
      const lower = query.toLowerCase();
      return allComments.find((c) => c.body.toLowerCase().includes(lower))?.id ?? null;
    }
    return (
      allComments.find((c) => hasWords(c.body, words))?.id ??
      allComments.find((c) => findWords(c.body, words).length > 0)?.id ??
      null
    );
  }, [find, allComments]);

  const matchRef = useRef<HTMLLIElement | null>(null);
  const consumedFindRef = useRef<string | null>(null);
  const findPagesLoadedRef = useRef(0);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onFindConsumedRef = useRef(props.onFindConsumed);
  onFindConsumedRef.current = props.onFindConsumed;
  useEffect(
    () => () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    },
    [],
  );
  useEffect(() => {
    const query = find?.trim();
    const findKey = query ? `${item.id}:${query}` : null;
    if (!findKey) {
      consumedFindRef.current = null;
      findPagesLoadedRef.current = 0;
      return;
    }
    if (!commentsQuery.data) return; // Wait until comments load before consuming
    if (consumedFindRef.current === findKey) return;

    if (!matchedCommentId) {
      if (
        commentsQuery.hasNextPage &&
        !commentsQuery.isFetchNextPageError &&
        findPagesLoadedRef.current < MAX_FIND_AUTO_PAGES
      ) {
        if (!commentsQuery.isFetchingNextPage) {
          findPagesLoadedRef.current += 1;
          void commentsQuery.fetchNextPage();
        }
        return;
      }
      consumedFindRef.current = findKey;
      onFindConsumedRef.current?.();
      return;
    }

    consumedFindRef.current = findKey;
    onFindConsumedRef.current?.();
    setHighlightedId(matchedCommentId);
    if (typeof matchRef.current?.scrollIntoView === "function") {
      matchRef.current.scrollIntoView({ block: "center" });
    }
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedId(null);
    }, 6_000);
  }, [
    item.id,
    find,
    commentsQuery.data,
    commentsQuery.hasNextPage,
    commentsQuery.isFetchingNextPage,
    commentsQuery.isFetchNextPageError,
    commentsQuery.fetchNextPage,
    matchedCommentId,
  ]);

  return (
    <Section
      title="Comments"
      count={commentCount}
      action={
        <button
          type="button"
          aria-pressed={showsHistory}
          onClick={() => setShowsHistory(!showsHistory)}
          className={TOOL_BUTTON}
        >
          <History className="h-3.5 w-3.5" />
          Show history
        </button>
      }
    >
      {backupNotice && (
        <BackupNotice
          key={backupNotice.id}
          notice={backupNotice}
          onDismiss={() => setBackupNotice(null)}
        />
      )}
      {commentsQuery.isError && !commentsQuery.data && (
        <LoadError
          message="Could not load the comments."
          onRetry={() => void commentsQuery.refetch()}
        />
      )}
      {(hasMoreComments || hasMoreEvents) && (
        <div className="flex flex-wrap items-center gap-2">
          {hasMoreComments && (
            <button
              type="button"
              disabled={commentsQuery.isFetchingNextPage}
              onClick={() => void commentsQuery.fetchNextPage()}
              className={SECONDARY_BUTTON}
            >
              {commentsQuery.isFetchingNextPage
                ? "Loading earlier comments…"
                : remainingComments > 0
                  ? `Show earlier comments (${remainingComments} more)`
                  : "Show earlier comments"}
            </button>
          )}
          {hasMoreEvents && (
            <button
              type="button"
              disabled={eventsQuery.isFetching || eventsQuery.isFetchingNextPage}
              onClick={() => void eventsQuery.fetchNextPage()}
              className={SECONDARY_BUTTON}
            >
              {eventsQuery.isFetchingNextPage ? "Loading earlier changes…" : "Show earlier changes"}
            </button>
          )}
        </div>
      )}
      {commentsQuery.isFetchNextPageError && (
        <p role="alert" className="text-xs text-danger">
          Could not load earlier comments.
        </p>
      )}
      {showsHistory && eventsQuery.isFetchNextPageError && (
        <p role="alert" className="text-xs text-danger">
          Could not load earlier changes.
        </p>
      )}
      {entries.length > 0 && (
        <ol className="space-y-3">
          {entries.map((entry) => {
            const isMatch = entry.entryType === "comment" && entry.comment.id === matchedCommentId;
            const isHighlighted =
              entry.entryType === "comment" && entry.comment.id === highlightedId;
            return (
              <li
                key={`${entry.entryType}-${entry.id}`}
                ref={isMatch ? matchRef : undefined}
                className={`text-xs ${isHighlighted ? "b4-search-hit -mx-2 px-2 py-1" : ""}`}
              >
                {entry.entryType === "comment" ? (
                  <Comment
                    {...props}
                    comment={entry.comment}
                    isEditing={editingCommentId === entry.comment.id}
                    onStartEdit={() => setEditingCommentId(entry.comment.id)}
                    onStopEdit={() =>
                      setEditingCommentId((curr) => (curr === entry.comment.id ? null : curr))
                    }
                  />
                ) : (
                  <Change
                    entry={entry}
                    onRequestRedact={(target) => {
                      redact.reset();
                      setEntryToRedact(target);
                    }}
                  />
                )}
              </li>
            );
          })}
        </ol>
      )}
      <WriteComment {...props} />
      {entryToRedact && (
        <Dialog
          title="Remove details from history?"
          busy={redact.isPending}
          onClose={() => setEntryToRedact(null)}
          actions={
            <button
              type="button"
              disabled={redact.isPending}
              onClick={() => redact.mutate(entryToRedact.id)}
              className={`${SECONDARY_BUTTON} text-danger`}
            >
              {redact.isPending ? "Removing…" : "Remove details from history"}
            </button>
          }
        >
          <p>
            The line stays in the history (for example, “Notes changed”), while the old text and
            values are permanently erased and can't be undone.
          </p>
          {redact.error && (
            <p role="alert" className="text-danger">
              {redact.error.message}
            </p>
          )}
        </Dialog>
      )}
    </Section>
  );
}

function Head(props: { by: string; at: string; editedAt?: string | null; children?: ReactNode }) {
  return (
    <div className="flex min-h-5 items-center gap-1.5 text-ink-muted">
      <span className="min-w-0 truncate font-medium text-ink-secondary">{props.by}</span>
      <time dateTime={props.at} title={formatMoment(props.at)} className="shrink-0">
        {shortMoment(props.at)}
      </time>
      {props.editedAt && (
        <span
          title={`Edited ${formatMoment(props.editedAt)}`}
          className="shrink-0 text-2xs text-ink-muted"
        >
          Edited
        </span>
      )}
      {props.children}
    </div>
  );
}

function Comment(
  props: CommentsProps & {
    comment: ItemComment;
    isEditing: boolean;
    onStartEdit: () => void;
    onStopEdit: () => void;
  },
) {
  const { item, comment, isEditing, onStartEdit, onStopEdit } = props;
  const kind = KINDS[comment.kind];
  const editable = canEditComment(comment);
  const isWaitingReply =
    comment.kind === "answer" && Boolean(comment.threadId?.startsWith(T3_WAITING_PREFIX));
  const isSoonReply =
    comment.kind === "answer" && Boolean(comment.threadId?.startsWith(T3_SOON_PREFIX));
  const isRefusedReply =
    comment.kind === "answer" && Boolean(comment.threadId?.startsWith(T3_REFUSED_PREFIX));
  const change = useUndoableChange();

  return (
    <article className="group">
      <Head by={actorName(comment)} at={comment.createdAt} editedAt={comment.editedAt}>
        {kind && <Badge tone={kind.tone}>{kind.name}</Badge>}
        {isWaitingReply && <Badge tone="amber">Not sent yet</Badge>}
        {isSoonReply && <Badge tone="plain">Sending soon</Badge>}
        {isRefusedReply && <Badge tone="danger">Not sent</Badge>}
        <span className="ml-auto flex shrink-0 items-center gap-0.5">
          {editable && !isEditing && (
            <button
              type="button"
              aria-label="Edit this comment"
              title="Edit"
              disabled={change.isPending}
              onClick={onStartEdit}
              className="shrink-0 rounded p-1 opacity-0 focus-visible:outline-hidden group-hover:opacity-100 hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:p-2 pointer-coarse:opacity-100"
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            aria-label="Delete this comment"
            title="Delete"
            disabled={change.isPending}
            onClick={() =>
              change.mutate({
                run: async (options) => {
                  await api.deleteItemComment(item.id, comment.id, options);
                  return "Deleted a comment";
                },
              })
            }
            className="shrink-0 rounded p-1 opacity-0 focus-visible:outline-hidden group-hover:opacity-100 hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:p-2 pointer-coarse:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </span>
      </Head>
      {isEditing ? (
        <EditComment
          item={item}
          spaces={props.spaces}
          comment={comment}
          canLinkPages={Boolean(props.onOpenPage)}
          onDone={onStopEdit}
        />
      ) : (
        <MarkdownPreview
          markdown={comment.body}
          onOpenItem={props.onOpenItem}
          onOpenPage={props.onOpenPage}
          linkRemoteImages
          className="mt-0.5 overflow-x-auto text-sm leading-relaxed text-ink-primary"
        />
      )}
      {isWaitingReply && (
        <p className="mt-1 text-xs text-warning">Not sent yet. T3 Code is closed.</p>
      )}
      {isRefusedReply && <p className="mt-1 text-xs text-danger">Didn't reach the agent.</p>}
    </article>
  );
}

interface CommentConflict {
  theirs: ItemComment;
  mine: string;
  clashes: readonly Clash[];
}

function readConflictComment(error: unknown): ItemComment | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const candidate = error.details?.comment;
  if (!candidate || typeof candidate !== "object") return null;
  const rec = candidate as Partial<ItemComment>;
  if (typeof rec.id !== "string" || typeof rec.body !== "string") return null;
  return rec as ItemComment;
}

function EditComment(props: {
  item: Item;
  spaces?: readonly SpaceWithMeta[];
  comment: ItemComment;
  canLinkPages: boolean;
  onDone: () => void;
}) {
  const { item, comment, onDone } = props;
  const queryClient = useQueryClient();
  const [base] = useState(() => ({ body: comment.body, updatedAt: comment.updatedAt }));
  const [text, setText] = useState(comment.body);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [conflict, setConflict] = useState<CommentConflict | null>(null);
  const boxRef = useRef<HTMLTextAreaElement | null>(null);

  const files = useAddFiles({
    value: text,
    onChange: setText,
    boxRef,
    maxLength: MAX_COMMENT_LENGTH,
  });
  const linkSuggestions = useTextareaLinkSuggestions({
    value: text,
    onChange: setText,
    boxRef,
    enabled: true,
    config: {
      canLinkPages: props.canLinkPages,
      canLinkItems: true,
      currentItemId: item.id,
      spaceId: item.spaceId,
      spaces: props.spaces,
    },
  });

  const save = useUndoableChange({ showsOwnError: true });
  useWarnBeforeUnload(text !== base.body || Boolean(conflict) || save.isPending);
  const trimmed = text.trim();
  const isTooLong = trimmed.length > MAX_COMMENT_LENGTH;
  const canSave = !save.isPending && trimmed !== "" && !isTooLong && files.status === "";

  function submitEdit(
    nextBody: string,
    expected: { expectedBody: string; expectedUpdatedAt: string },
    baseBody: string,
  ) {
    setErrorMessage(null);
    save.mutate(
      {
        run: async (options) => {
          try {
            await api.updateItemComment(
              item.id,
              comment.id,
              { body: nextBody, ...expected },
              options,
            );
            return "Updated a comment";
          } catch (err) {
            const theirs = readConflictComment(err);
            if (!theirs) throw err;
            const merged = mergeTexts(baseBody, nextBody, theirs.body);
            if (merged.clashes.length === 0) {
              await api.updateItemComment(
                item.id,
                comment.id,
                {
                  body: merged.text,
                  expectedBody: theirs.body,
                  expectedUpdatedAt: theirs.updatedAt,
                },
                options,
              );
              return "Updated a comment";
            }
            setConflict({ theirs, mine: nextBody, clashes: merged.clashes });
            throw err;
          }
        },
      },
      {
        onSuccess: () => {
          setConflict(null);
          onDone();
        },
        onError: (err) => {
          if (readConflictComment(err)) return;
          setErrorMessage(err instanceof Error ? err.message : "Could not save the comment.");
        },
      },
    );
  }

  function handleSave() {
    if (!canSave) return;
    if (trimmed === base.body) {
      onDone();
      return;
    }
    submitEdit(trimmed, { expectedBody: base.body, expectedUpdatedAt: base.updatedAt }, base.body);
  }

  return (
    <div className="mt-1 space-y-2">
      <form
        aria-label="Edit comment"
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          handleSave();
        }}
      >
        <div className="relative">
          <AutoGrowTextarea
            ref={boxRef}
            autoFocus
            aria-label="Edit comment"
            aria-invalid={isTooLong || undefined}
            {...files.dropZone}
            onPaste={files.onPaste}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setErrorMessage(null);
              linkSuggestions.syncCaret(event.currentTarget);
            }}
            onSelect={(event) => linkSuggestions.syncCaret(event.currentTarget)}
            onClick={(event) => linkSuggestions.syncCaret(event.currentTarget)}
            onBlur={linkSuggestions.onBlur}
            onKeyDown={(event) => {
              if (linkSuggestions.onKeyDown(event)) return;
              if (event.key === "Escape") {
                event.preventDefault();
                onDone();
              } else if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                handleSave();
              }
            }}
            className={`rounded-lg border bg-surface-base text-sm text-ink-primary *:min-h-16 *:px-3 *:py-2 after:px-3 after:py-2 ${
              isTooLong
                ? "border-danger focus-within:border-danger"
                : "border-border-subtle focus-within:border-accent"
            }`}
          />
          {linkSuggestions.popover}
        </div>
        <LengthNotice length={trimmed.length} max={MAX_COMMENT_LENGTH} label="A comment" />
        {errorMessage && (
          <p role="alert" className="text-xs text-danger">
            {errorMessage}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="mr-auto flex min-w-0 items-center gap-1">
            <AddFilesButton files={files} />
          </span>
          <button type="button" onClick={onDone} className={QUIET_BUTTON}>
            Cancel
          </button>
          <button type="submit" disabled={!canSave} className={PRIMARY_BUTTON}>
            {save.isPending ? "Saving…" : "Save"}
          </button>
        </div>
      </form>

      {conflict && (
        <Dialog
          title="Which text do you want to keep?"
          closeLabel="Later"
          wide
          busy={save.isPending}
          onClose={() => setConflict(null)}
          actions={
            <>
              <button
                type="button"
                disabled={save.isPending}
                onClick={() => {
                  setConflict(null);
                  void queryClient.invalidateQueries({
                    queryKey: queryKeys.itemTimelinePrefix,
                  });
                  onDone();
                }}
                className={SECONDARY_BUTTON}
              >
                Use the other version
              </button>
              <button
                type="button"
                disabled={save.isPending}
                onClick={() => {
                  const chosen = mergeTexts(
                    base.body,
                    conflict.mine,
                    conflict.theirs.body,
                    "mine",
                  ).text;
                  submitEdit(
                    chosen,
                    {
                      expectedBody: conflict.theirs.body,
                      expectedUpdatedAt: conflict.theirs.updatedAt,
                    },
                    conflict.theirs.body,
                  );
                }}
                className={PRIMARY_BUTTON}
              >
                Keep mine
              </button>
            </>
          }
        >
          <p>
            Another window changed this comment while you were editing it. The other version stays
            in the history of this item, so you can still get it back.
          </p>
          {conflict.clashes.map((clash, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: clashes have no ids and never reorder
            <div key={`${index}-${clash.mine}`} className="grid gap-3 sm:grid-cols-2">
              <section aria-label="You wrote" className="min-w-0 space-y-1">
                <h3 className="text-xs text-ink-secondary">You wrote</h3>
                <div className="max-h-60 overflow-y-auto rounded-md border border-border-subtle bg-surface-base p-3">
                  <MarkdownPreview
                    markdown={clash.mine}
                    linkRemoteImages
                    className="text-sm leading-relaxed text-ink-primary"
                  />
                </div>
              </section>
              <section aria-label="Another window wrote" className="min-w-0 space-y-1">
                <h3 className="text-xs text-ink-secondary">Another window wrote</h3>
                <div className="max-h-60 overflow-y-auto rounded-md border border-border-subtle bg-surface-base p-3">
                  <MarkdownPreview
                    markdown={clash.theirs}
                    linkRemoteImages
                    className="text-sm leading-relaxed text-ink-primary"
                  />
                </div>
              </section>
            </div>
          ))}
        </Dialog>
      )}
    </div>
  );
}

function Change({
  entry,
  onRequestRedact,
}: {
  entry: TimelineEventEntry;
  onRequestRedact: (entry: TimelineEventEntry) => void;
}) {
  const canRedact = !entry.redacted && (entry.changes.length > 0 || entry.hasDetails !== false);
  return (
    <div className="group">
      <Head by={actorName(entry)} at={entry.createdAt}>
        {entry.isUndone && <UndoneTag />}
        {canRedact && (
          <button
            type="button"
            aria-label={`Remove details from history: ${entry.summary}`}
            onClick={() => onRequestRedact(entry)}
            className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-2xs text-ink-muted opacity-0 focus-visible:outline-hidden group-hover:opacity-100 hover:bg-surface-hover hover:text-danger focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:opacity-100"
          >
            Remove details from history
          </button>
        )}
      </Head>
      {entry.changes.length > 0 ? (
        <FieldChanges changes={entry.changes} />
      ) : entry.redacted ? (
        <p className="text-ink-muted">
          <BidiSentence text={entry.summary} />
          <RedactedTag />
        </p>
      ) : (
        <p className="text-ink-secondary">
          <BidiSentence text={entry.summary} />
        </p>
      )}
    </div>
  );
}

/** A comment, the answer to what an agent has asked, or something for the agent that has it. */
function WriteComment({
  item,
  spaces,
  agentsOn,
  hasChat,
  boxRef,
  onAccept,
  onOpenPage,
}: CommentsProps) {
  const isOpen = isItemOpen(item, spaces);
  const isGithubOnly = githubSenseUrl(item, hasChat) !== null;
  const waitsForMe = item.waitingOn === "me" && isOpen && !isGithubOnly;
  const canTellAgent = hasChat && agentsOn && isOpen;
  /** While the agent has the item, what someone writes is for the agent first. */
  const isForAgent = canTellAgent && item.waitingOn === "agent";
  const purpose = waitsForMe ? "answer" : isForAgent ? "message" : "note";
  const writing = useWriting(item, { purpose, boxRef });
  const { canSend, comment, reply } = writing;
  const sendKey = shortcutLabel("Enter");
  const box = {
    answer: {
      name: `Reply to "${item.title}"`,
      hint: replyHint(item),
      send: () => reply(mainHandback(agentsOn)),
    },
    message: {
      name: "Write to the agent",
      hint: `Write to the agent (${sendKey} to send)`,
      send: () => reply("agent"),
    },
    note: {
      name: "Write a comment",
      hint: `Write a comment (${sendKey} to add it)`,
      send: comment,
    },
  }[purpose];

  const openQuestions = waitsForMe ? readOpenQuestions(item) : [];

  return (
    <div className="space-y-2">
      {openQuestions.length > 1 ? (
        <ul
          aria-label="Open questions"
          className="space-y-2 rounded-lg border border-border-subtle bg-surface-card p-3"
        >
          {openQuestions.map((q) => (
            <li key={q.id} className="space-y-1.5">
              <p className="b4-bidi text-sm break-words text-ink-primary">{q.question}</p>
              {q.answers.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  <QuestionAnswerButtons item={item} question={q} agentsOn={agentsOn} />
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : waitsForMe ? (
        <div className="flex flex-wrap gap-1.5 empty:hidden">
          <AnswerButtons item={item} agentsOn={agentsOn} onAccept={onAccept} />
        </div>
      ) : null}
      <WriteForm
        writing={writing}
        name={box.name}
        hint={box.hint}
        links={{
          canLinkPages: Boolean(onOpenPage),
          canLinkItems: true,
          currentItemId: item.id,
          spaceId: item.spaceId,
          spaces,
        }}
        className="bg-surface-base"
        onEscape={(field) => {
          const panel = field.closest<HTMLElement>("[data-item-panel]");
          if (panel) panel.focus({ preventScroll: true });
          else field.blur();
        }}
        onSend={box.send}
      >
        {purpose !== "note" && (
          <button
            type="button"
            title={waitsForMe ? "It still waits for you then" : "The agent isn't told then"}
            disabled={!canSend}
            onClick={comment}
            className={QUIET_BUTTON}
          >
            Only comment
          </button>
        )}
        {purpose === "answer" && (
          <ReplyButtons agentsOn={agentsOn} disabled={!canSend} onReply={reply} />
        )}
        {purpose === "message" && (
          <button type="submit" disabled={!canSend} className={PRIMARY_BUTTON}>
            Send to the agent
          </button>
        )}
        {purpose === "note" && (
          <>
            {canTellAgent && (
              <button
                type="button"
                title="It goes on with the item then"
                disabled={!canSend}
                onClick={() => reply("agent")}
                className={SECONDARY_BUTTON}
              >
                Send to the agent
              </button>
            )}
            <button type="submit" disabled={!canSend} className={PRIMARY_BUTTON}>
              Comment
            </button>
          </>
        )}
      </WriteForm>
    </div>
  );
}
