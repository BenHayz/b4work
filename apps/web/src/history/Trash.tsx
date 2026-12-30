import type { ModuleId, TrashEntityType, TrashEntry } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RotateCcw, Trash2 } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useRestore } from "../lib/useRestore.ts";
import { Bidi } from "../ui/BidiText.tsx";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { LoadError } from "../ui/LoadError.tsx";
import { LIST_CARD } from "../ui/listStyles.ts";
import { BackupNotice, type BackupNoticeInfo } from "./BackupNotice.tsx";
import type { IsModuleOn } from "./HistoryView.tsx";
import { KindSelect, SearchBox } from "./parts.tsx";

const KINDS: ReadonlyArray<{
  value: TrashEntityType;
  name: string;
  plural?: string;
  module?: ModuleId;
}> = [
  { value: "item", name: "Item" },
  { value: "page", name: "Page", module: "pages" },
  { value: "project", name: "List / Project", plural: "Lists & Projects" },
  { value: "habit", name: "Habit", module: "habits" },
  { value: "cycle", name: "Cycle", module: "cycles" },
  { value: "space", name: "Space" },
];

function kindName(entry: TrashEntry): string {
  if (entry.entityType === "project") {
    return entry.meta === "List" ? "List" : "Project";
  }
  return KINDS.find((kind) => kind.value === entry.entityType)?.name ?? entry.entityType;
}

function purgeExplanation(entry: TrashEntry): string {
  switch (entry.entityType) {
    case "item":
      return "This permanently removes this item, any subtasks deleted with it, its comments, its history, and any files that nothing else uses. It can't be undone.";
    case "page":
      return "This permanently removes this page, all of its versions, its history, and any files that nothing else uses. It can't be undone.";
    case "space":
      return "This permanently removes this Space and everything inside it — its lists, items, pages, habits, cycles, history, and any files that nothing else uses. It can't be undone.";
    case "project":
      return entry.meta === "List"
        ? "This permanently removes this list and its history. Any items deleted with it stay in Trash until restored or permanently deleted. It can't be undone."
        : "This permanently removes this project and its history. Any items deleted with it stay in Trash until restored or permanently deleted. It can't be undone.";
    case "habit":
      return "This permanently removes this habit, its logged days, and its history. It can't be undone.";
    case "cycle":
      return "This permanently removes this cycle and its history. It can't be undone.";
  }
}

/** What was deleted, and can be restored or deleted for good. */
export function Trash(props: { isModuleOn: IsModuleOn }) {
  const queryClient = useQueryClient();
  const { restore, isBusy } = useRestore();
  const [kind, setKind] = useState<TrashEntityType | "">("");
  const [search, setSearch] = useState("");
  const [subtaskToRestore, setSubtaskToRestore] = useState<TrashEntry | null>(null);
  const [entryToPurge, setEntryToPurge] = useState<TrashEntry | null>(null);
  const [backupNotice, setBackupNotice] = useState<BackupNoticeInfo | null>(null);

  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.trash(kind || "all", search),
    queryFn: () =>
      api.listTrash({ entityType: kind || undefined, q: search || undefined, limit: 100 }),
    placeholderData: keepPreviousData,
  });

  const purge = useMutation({
    mutationFn: (entry: TrashEntry) =>
      api.purgeTrash({ entityType: entry.entityType, id: entry.id }),
    meta: { showsOwnError: true },
    onSuccess: ({ purged }) => {
      setEntryToPurge(null);
      void queryClient.invalidateQueries();
      const extra = purged.purgedSubtaskCount
        ? ` and ${countOf(purged.purgedSubtaskCount, "subtask")}`
        : "";
      setBackupNotice({
        id: `${purged.entityType}:${purged.id}`,
        lead: `Deleted "${purged.title}"${extra} for good.`,
        localBackups: purged.localBackups,
        offsiteBackupDir: purged.offsiteBackupDir,
      });
    },
  });

  const busy = isBusy || purge.isPending;

  return (
    <div className="space-y-4">
      <p className="text-sm text-ink-secondary">
        What you delete stays here, so you can restore it or delete it for good.
      </p>
      {backupNotice && (
        <BackupNotice
          key={backupNotice.id}
          notice={backupNotice}
          onDismiss={() => setBackupNotice(null)}
        />
      )}
      <div className="flex flex-wrap items-center gap-2">
        <KindSelect
          label="What was deleted"
          value={kind}
          onChange={(value) => setKind(value as TrashEntityType | "")}
          options={KINDS.filter(({ module }) => !module || props.isModuleOn(module)).map(
            ({ value, name, plural }) => ({ value, label: plural ?? `${name}s` }),
          )}
        />
        <SearchBox label="Search the trash" onSearch={setSearch} />
      </div>
      {isError ? (
        <LoadError message="Could not load the trash." onRetry={() => void refetch()} />
      ) : !data ? (
        <p className="text-sm text-ink-secondary">Loading trash...</p>
      ) : data.entries.length === 0 ? (
        <p className="text-sm text-ink-secondary">
          {kind || search ? "Nothing in the trash matches." : "The trash is empty."}
        </p>
      ) : (
        <ul aria-label="Trash" className={LIST_CARD}>
          {data.entries.map((entry) => (
            <li
              key={`${entry.entityType}:${entry.id}`}
              className="flex items-center justify-between gap-4 px-4 py-3"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <p className="b4-bidi text-sm break-words text-ink-primary">{entry.title}</p>
                <p className="text-xs text-ink-muted">
                  {entry.parentTitle ? (
                    <>
                      Subtask of "<Bidi>{entry.parentTitle}</Bidi>"
                    </>
                  ) : (
                    kindName(entry)
                  )}
                  {entry.spaceName && entry.entityType !== "space" && (
                    <>
                      {" "}
                      in <Bidi>{entry.spaceName}</Bidi>
                    </>
                  )}{" "}
                  · {formatMoment(entry.deletedAt)}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {entry.parentSpaceDeleted ? (
                  <span className="shrink-0 text-xs text-warning">Restore its Space first</span>
                ) : (
                  <button
                    type="button"
                    aria-label={`Restore "${entry.title}"`}
                    disabled={busy}
                    onClick={() => {
                      if (entry.entityType === "item" && entry.parentDeleted) {
                        setSubtaskToRestore(entry);
                      } else {
                        restore(entry);
                      }
                    }}
                    className={QUIET_BUTTON}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Restore
                  </button>
                )}
                <button
                  type="button"
                  aria-label={`Delete "${entry.title}" for good`}
                  disabled={busy}
                  onClick={() => {
                    purge.reset();
                    setEntryToPurge(entry);
                  }}
                  className={`${QUIET_BUTTON} text-danger hover:text-danger`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete for good
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {subtaskToRestore && (
        <Dialog
          title={`Restore "${subtaskToRestore.title}"?`}
          busy={isBusy}
          onClose={() => setSubtaskToRestore(null)}
          actions={
            <>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  const target = subtaskToRestore;
                  setSubtaskToRestore(null);
                  restore({ entityType: target.entityType, id: target.id });
                }}
                className={SECONDARY_BUTTON}
              >
                Restore on its own
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  const target = subtaskToRestore;
                  setSubtaskToRestore(null);
                  restore({ entityType: target.entityType, id: target.id, includeParent: true });
                }}
                className={PRIMARY_BUTTON}
              >
                Restore both
              </button>
            </>
          }
        >
          <p>
            This was a subtask of “<Bidi>{subtaskToRestore.parentTitle ?? "its parent"}</Bidi>”,
            which is in the trash too. Restore both to keep them together, or restore this one as an
            item of its own.
          </p>
        </Dialog>
      )}
      {entryToPurge && (
        <Dialog
          title={`Delete "${entryToPurge.title}" for good?`}
          busy={purge.isPending}
          onClose={() => setEntryToPurge(null)}
          actions={
            <button
              type="button"
              disabled={purge.isPending}
              onClick={() => purge.mutate(entryToPurge)}
              className={`${SECONDARY_BUTTON} text-danger`}
            >
              {purge.isPending ? "Deleting…" : "Delete for good"}
            </button>
          }
        >
          <p>{purgeExplanation(entryToPurge)}</p>
          {purge.error && (
            <p role="alert" className="text-danger">
              {purge.error.message}
            </p>
          )}
        </Dialog>
      )}
    </div>
  );
}
