import type { ActorType, HistoryEntry, ModuleId } from "@b4work/contracts";
import { actorName } from "@b4work/contracts/agents";
import { countOf } from "@b4work/contracts/words";
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Eraser, RotateCcw, RotateCw } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { formatDay, formatTime } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useToast } from "../lib/toast.tsx";
import { useSafeUndo } from "../lib/useItemMutations.ts";
import { Bidi, BidiSentence } from "../ui/BidiText.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { LoadError } from "../ui/LoadError.tsx";
import { LIST_CARD } from "../ui/listStyles.ts";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { BackupNotice, type BackupNoticeInfo } from "./BackupNotice.tsx";
import type { IsModuleOn } from "./HistoryView.tsx";
import { FieldChanges, KindSelect, RedactedTag, SearchBox, UndoneTag } from "./parts.tsx";

const PAGE_SIZE = 50;
/** More than this many fields say less than the summary does. */
const MAX_FIELDS = 6;

const KINDS: ReadonlyArray<{ value: string; label: string; module?: ModuleId }> = [
  { value: "item", label: "Items" },
  { value: "comment", label: "Comments" },
  { value: "page", label: "Pages", module: "pages" },
  { value: "habit", label: "Habits", module: "habits" },
  { value: "focus_session", label: "Focus sessions", module: "today" },
  { value: "cycle", label: "Cycles", module: "cycles" },
  { value: "space", label: "Spaces" },
  { value: "status", label: "Statuses" },
  { value: "label", label: "Labels" },
  { value: "field_def", label: "Custom fields", module: "custom_fields" },
  { value: "module", label: "Modules" },
  { value: "proposal", label: "Approvals", module: "agents" },
];

type Who = "all" | ActorType;

/** Everything that changed, newest first. */
export function ChangeLog(props: { isModuleOn: IsModuleOn; threadId?: string; batchId?: string }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const safeUndo = useSafeUndo();
  const [who, setWho] = useState<Who>("all");
  const [kind, setKind] = useState("");
  const [search, setSearch] = useState("");
  const [entryToRedact, setEntryToRedact] = useState<HistoryEntry | null>(null);
  const [backupNotice, setBackupNotice] = useState<BackupNoticeInfo | null>(null);
  const threadId = props.threadId?.trim() || undefined;
  const batchId = threadId ? undefined : props.batchId?.trim() || undefined;

  const history = useInfiniteQuery({
    queryKey: queryKeys.history(who, kind, search, threadId ?? "", batchId ?? ""),
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api.listHistory({
        limit: PAGE_SIZE,
        beforeSeq: pageParam || undefined,
        actorType: who === "all" ? undefined : who,
        entityType: kind || undefined,
        threadId,
        batchId,
        q: search || undefined,
      }),
    getNextPageParam: ({ entries }) =>
      entries.length === PAGE_SIZE ? entries.at(-1)?.seq : undefined,
    placeholderData: keepPreviousData,
  });

  const undo = useMutation({
    mutationFn: (entry: HistoryEntry) => api.undoEvent(entry.id),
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

  const redact = useMutation({
    mutationFn: (entry: HistoryEntry) => api.redactEvent(entry.id),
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

  const allEntries = history.data?.pages.flatMap((page) => page.entries) ?? [];
  const days = groupByDay(allEntries);
  const chatActorLabel = threadId && allEntries[0] ? actorName(allEntries[0]) : null;
  const isFiltered =
    who !== "all" || kind !== "" || search !== "" || Boolean(threadId) || Boolean(batchId);
  const busy = undo.isPending || redact.isPending;

  return (
    <div className="space-y-4">
      {backupNotice && (
        <BackupNotice
          key={backupNotice.id}
          notice={backupNotice}
          onDismiss={() => setBackupNotice(null)}
        />
      )}
      {(threadId || batchId) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface-elevated px-3 py-2 text-xs text-ink-secondary">
          <span>
            {threadId
              ? chatActorLabel
                ? `Showing changes from this ${chatActorLabel} chat.`
                : "Showing changes from one chat."
              : "Showing changes from one batch."}
          </span>
          <Link
            to="/activity"
            search={{ section: undefined, thread: undefined, batch: undefined }}
            className="font-medium text-ink-primary underline decoration-dotted underline-offset-2 hover:decoration-solid focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
          >
            Show all history
          </Link>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl<Who>
          label="Who made the change"
          value={who}
          onChange={setWho}
          options={[
            { value: "all", label: "Everyone" },
            { value: "user", label: "You" },
            ...(props.isModuleOn("agents") ? [{ value: "agent", label: "Agents" } as const] : []),
            { value: "system", label: "B4Work" },
          ]}
        />
        <KindSelect
          label="What was changed"
          value={kind}
          onChange={setKind}
          options={KINDS.filter(({ module }) => !module || props.isModuleOn(module))}
        />
        <SearchBox label="Search changes" onSearch={setSearch} />
      </div>

      {history.isError ? (
        <LoadError message="Could not load the history." onRetry={() => void history.refetch()} />
      ) : !history.data ? (
        <p className="text-sm text-ink-secondary">Loading history...</p>
      ) : days.length === 0 ? (
        <p className="text-sm text-ink-secondary">
          {isFiltered ? "No changes match." : "Nothing has changed yet."}
        </p>
      ) : (
        days.map(({ day, entries }) => (
          <section key={entries[0]?.id} className="space-y-2">
            <h2 className="text-xs font-medium text-ink-muted">{day}</h2>
            <ul className={LIST_CARD}>
              {entries.map((entry) => {
                const canRedact =
                  !entry.redacted && (entry.changes.length > 0 || entry.hasDetails !== false);
                return (
                  <li key={entry.id} className="flex items-start justify-between gap-4 px-4 py-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <p
                        className={`text-sm break-words ${entry.redacted ? "text-ink-secondary" : "text-ink-primary"}`}
                      >
                        <BidiSentence text={entry.summary} />
                        {entry.parentTitle && (
                          <span className="text-ink-secondary">
                            {" "}
                            · <Bidi className="b4-bidi">{entry.parentTitle}</Bidi>
                          </span>
                        )}
                        {entry.isUndone && <UndoneTag />}
                        {entry.redacted && <RedactedTag />}
                      </p>
                      <FieldChanges changes={entry.changes} max={MAX_FIELDS} />
                      <p className="text-xs text-ink-muted">
                        {actorName(entry)} · {formatTime(new Date(entry.createdAt))}
                      </p>
                    </div>
                    {(entry.undoable || canRedact) && (
                      <div className="flex shrink-0 items-center gap-1">
                        {entry.undoable && (
                          <UndoButton
                            entry={entry}
                            disabled={busy}
                            onClick={() => undo.mutate(entry)}
                          />
                        )}
                        {canRedact && (
                          <button
                            type="button"
                            aria-label={`Remove details from history: ${entry.summary}`}
                            disabled={busy}
                            onClick={() => {
                              redact.reset();
                              setEntryToRedact(entry);
                            }}
                            className={QUIET_BUTTON}
                          >
                            <Eraser className="h-3.5 w-3.5" />
                            Remove details from history
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ))
      )}

      {history.hasNextPage && (
        <button
          type="button"
          disabled={history.isFetchingNextPage}
          onClick={() => void history.fetchNextPage()}
          className={SECONDARY_BUTTON}
        >
          {history.isFetchingNextPage ? "Loading…" : "Show older changes"}
        </button>
      )}

      {entryToRedact && (
        <Dialog
          title="Remove details from history?"
          busy={redact.isPending}
          onClose={() => setEntryToRedact(null)}
          actions={
            <button
              type="button"
              disabled={redact.isPending}
              onClick={() => redact.mutate(entryToRedact)}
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
    </div>
  );
}

function UndoButton(props: { entry: HistoryEntry; disabled: boolean; onClick: () => void }) {
  const isUndo = props.entry.action !== "event.undone";
  const Icon = isUndo ? RotateCcw : RotateCw;
  const label = isUndo ? "Undo" : "Redo";
  return (
    <button
      type="button"
      aria-label={`${label}: ${props.entry.summary}`}
      disabled={props.disabled}
      onClick={props.onClick}
      className={QUIET_BUTTON}
    >
      <Icon className="h-3.5 w-3.5" />
      {label}
    </button>
  );
}

function groupByDay(entries: HistoryEntry[]): Array<{ day: string; entries: HistoryEntry[] }> {
  const days: Array<{ day: string; entries: HistoryEntry[] }> = [];
  for (const entry of entries) {
    const day = formatDay(new Date(entry.createdAt));
    const latest = days.at(-1);
    if (latest?.day === day) latest.entries.push(entry);
    else days.push({ day, entries: [entry] });
  }
  return days;
}
