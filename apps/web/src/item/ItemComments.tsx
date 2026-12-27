import type {
  Item,
  ItemComment,
  ItemCommentKind,
  ItemTimelineEntry,
  SpaceWithMeta,
} from "@b4work/contracts";
import {
  T3_REFUSED_PREFIX,
  T3_SOON_PREFIX,
  T3_WAITING_PREFIX,
  actorName,
} from "@b4work/contracts/agents";
import { findWords, hasWords, searchWords } from "@b4work/contracts/searchWords";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { History, X } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { BackupNotice, type BackupNoticeInfo } from "../history/BackupNotice.tsx";
import { FieldChanges, RedactedTag, UndoneTag } from "../history/parts.tsx";
import { api } from "../lib/api.ts";
import { formatMoment, shortMoment } from "../lib/date.ts";
import { shortcutLabel } from "../lib/platform.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { mainHandback } from "../lib/useReply.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { useWriting } from "../lib/useWriting.ts";
import { AnswerButtons } from "../ui/AnswerButtons.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Badge } from "../ui/ItemBadges.tsx";
import { LoadError } from "../ui/LoadError.tsx";
import { MarkdownPreview } from "../ui/MarkdownPreview.tsx";
import { ReplyButtons, githubSenseUrl, replyHint } from "../ui/ReplyForm.tsx";
import { Section } from "../ui/Section.tsx";
import { WriteForm } from "../ui/WriteForm.tsx";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON, TOOL_BUTTON } from "../ui/buttonStyles.ts";

/** Ordinary comments need no name. */
const KINDS: Partial<
  Record<ItemCommentKind, { name: string; tone: "amber" | "indigo" | "plain" }>
> = {
  question: { name: "Question", tone: "amber" },
  answer: { name: "Reply", tone: "plain" },
  handoff: { name: "Hand-off", tone: "indigo" },
};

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
  const [showsHistory, setShowsHistory] = useState(false);
  const [entryToRedact, setEntryToRedact] = useState<Extract<
    ItemTimelineEntry,
    { entryType: "event" }
  > | null>(null);
  const [backupNotice, setBackupNotice] = useState<BackupNoticeInfo | null>(null);
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.itemTimeline(item.id),
    queryFn: () => api.getItemTimeline(item.id),
  });
  const entries = data?.entries.filter(({ entryType }) => showsHistory || entryType === "comment");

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
    if (!query || !data?.comments.length) return null;
    const words = searchWords(query);
    if (words.length === 0) {
      const lower = query.toLowerCase();
      return data.comments.find((c) => c.body.toLowerCase().includes(lower))?.id ?? null;
    }
    return (
      data.comments.find((c) => hasWords(c.body, words))?.id ??
      data.comments.find((c) => findWords(c.body, words).length > 0)?.id ??
      null
    );
  }, [find, data?.comments]);

  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const matchRef = useRef<HTMLLIElement | null>(null);
  const consumedFindRef = useRef<string | null>(null);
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
    if (!query) {
      consumedFindRef.current = null;
      return;
    }
    if (!data) return; // Wait until comments load before consuming
    if (consumedFindRef.current === query) return;
    consumedFindRef.current = query;
    onFindConsumedRef.current?.();
    if (!matchedCommentId) return;
    setHighlightedId(matchedCommentId);
    if (typeof matchRef.current?.scrollIntoView === "function") {
      matchRef.current.scrollIntoView({ block: "center" });
    }
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedId(null);
    }, 6_000);
  }, [find, data, matchedCommentId]);

  return (
    <Section
      title="Comments"
      count={data?.commentCount}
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
      {isError && !data && (
        <LoadError message="Could not load the comments." onRetry={() => void refetch()} />
      )}
      {data?.hasMoreComments && (
        <p className="text-xs text-ink-muted">
          These are the latest {data.comments.length} of {data.commentCount}.
        </p>
      )}
      {entries && entries.length > 0 && (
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
                  <Comment {...props} comment={entry.comment} />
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

function Head(props: { by: string; at: string; children?: ReactNode }) {
  return (
    <div className="flex min-h-5 items-center gap-1.5 text-ink-muted">
      <span className="min-w-0 truncate font-medium text-ink-secondary">{props.by}</span>
      <time dateTime={props.at} title={formatMoment(props.at)} className="shrink-0">
        {shortMoment(props.at)}
      </time>
      {props.children}
    </div>
  );
}

function Comment(props: CommentsProps & { comment: ItemComment }) {
  const { item, comment } = props;
  const kind = KINDS[comment.kind];
  const isWaitingReply =
    comment.kind === "answer" && Boolean(comment.threadId?.startsWith(T3_WAITING_PREFIX));
  const isSoonReply =
    comment.kind === "answer" && Boolean(comment.threadId?.startsWith(T3_SOON_PREFIX));
  const isRefusedReply =
    comment.kind === "answer" && Boolean(comment.threadId?.startsWith(T3_REFUSED_PREFIX));
  const change = useUndoableChange();
  return (
    <article className="group">
      <Head by={actorName(comment)} at={comment.createdAt}>
        {kind && <Badge tone={kind.tone}>{kind.name}</Badge>}
        {isWaitingReply && <Badge tone="amber">Not sent yet</Badge>}
        {isSoonReply && <Badge tone="plain">Sending soon</Badge>}
        {isRefusedReply && <Badge tone="danger">Not sent</Badge>}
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
          className="ml-auto shrink-0 rounded p-1 opacity-0 outline-hidden group-hover:opacity-100 hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:p-2 pointer-coarse:opacity-100"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </Head>
      <MarkdownPreview
        markdown={comment.body}
        onOpenItem={props.onOpenItem}
        onOpenPage={props.onOpenPage}
        linkRemoteImages
        className="mt-0.5 overflow-x-auto text-sm leading-relaxed text-ink-primary"
      />
      {isWaitingReply && (
        <p className="mt-1 text-xs text-warning">Not sent yet. T3 Code is closed.</p>
      )}
      {isRefusedReply && <p className="mt-1 text-xs text-danger">Didn't reach the agent.</p>}
    </article>
  );
}

function Change({
  entry,
  onRequestRedact,
}: {
  entry: Extract<ItemTimelineEntry, { entryType: "event" }>;
  onRequestRedact: (entry: Extract<ItemTimelineEntry, { entryType: "event" }>) => void;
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
            className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-[11px] text-ink-muted opacity-0 outline-hidden group-hover:opacity-100 hover:bg-surface-hover hover:text-danger focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:opacity-100"
          >
            Remove details from history
          </button>
        )}
      </Head>
      {entry.changes.length > 0 ? (
        <FieldChanges changes={entry.changes} />
      ) : entry.redacted ? (
        <p className="text-ink-muted">
          {entry.summary}
          <RedactedTag />
        </p>
      ) : (
        <p className="text-ink-secondary">{entry.summary}</p>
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
  const isGithubOnly = githubSenseUrl(item, hasChat) !== null;
  const waitsForMe = item.waitingOn === "me" && !item.completedAt && !isGithubOnly;
  const canTellAgent = hasChat && agentsOn && !item.completedAt && !item.archivedAt;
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

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1.5 empty:hidden">
        <AnswerButtons item={item} agentsOn={agentsOn} onAccept={onAccept} />
      </div>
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
        onEscape={(field) => field.blur()}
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
