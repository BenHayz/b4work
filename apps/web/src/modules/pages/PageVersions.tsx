import type { PageRevision } from "@b4work/contracts";
import { actorName } from "@b4work/contracts/agents";
import type { DiffHunk } from "@b4work/contracts/textDiff";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { BackupNotice, type BackupNoticeInfo } from "../../history/BackupNotice.tsx";
import { api } from "../../lib/api.ts";
import { formatMoment } from "../../lib/date.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useCopyText } from "../../lib/useCopyText.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { Dialog } from "../../ui/Dialog.tsx";
import { LoadError } from "../../ui/LoadError.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { TextChanges } from "./TextChanges.tsx";

const MOST_SHOWN = 50;

type VersionViewMode = "changes" | "diffNow" | "full";

const TAKE_BACK_BUTTON =
  "inline-flex shrink-0 items-center justify-center rounded-md border border-border-subtle bg-surface-elevated px-2 py-0.5 text-xs font-medium text-ink-primary transition-colors hover:border-border-strong hover:bg-surface-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-40";

export type TakeBackPartInput = { title: string } | { hunk: DiffHunk; baseContentMd: string };

/** The versions of a page: what each one changed, how it differs from now, full text, and restore. */
export function PageVersions(props: {
  pageId: string;
  currentTitle: string;
  currentContentMd: string;
  onGoBack: (version: PageRevision) => Promise<void>;
  onTakeBackPart?: (part: TakeBackPartInput) => Promise<string>;
  onUndoTakeBack?: (batchId: string) => Promise<void>;
  onClose: () => void;
}) {
  const { pageId, currentTitle, currentContentMd, onClose } = props;
  const queryClient = useQueryClient();
  const copyText = useCopyText();
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<VersionViewMode>("changes");
  const [lastTakenBack, setLastTakenBack] = useState<{ batchId: string; label: string } | null>(
    null,
  );
  const [versionToRemove, setVersionToRemove] = useState<PageRevision | null>(null);
  const [backupNotice, setBackupNotice] = useState<BackupNoticeInfo | null>(null);
  const { data, isPending, isError, refetch } = useQuery({
    queryKey: queryKeys.pageVersions(pageId),
    // One more than shows, to say what the last one changed
    queryFn: () => api.listPageRevisions(pageId, MOST_SHOWN + 1),
  });
  const versions = data?.revisions ?? [];
  const index = Math.max(
    0,
    versions.findIndex(({ id }) => id === chosenId),
  );
  const chosen = versions[index];
  const before = versions[index + 1];
  const isLatest = index === 0;
  const effectiveMode: VersionViewMode = isLatest && viewMode === "diffNow" ? "changes" : viewMode;

  const goBack = useMutation({
    mutationFn: props.onGoBack,
    onMutate: () => {
      takeBack.reset();
      undoTakeBack.reset();
    },
    onSuccess: onClose,
    meta: { showsOwnError: true },
  });

  const takeBack = useMutation({
    mutationFn: async (input: { versionId: string; part: TakeBackPartInput; label: string }) => {
      if (!props.onTakeBackPart) return null;
      setChosenId(input.versionId);
      const batchId = await props.onTakeBackPart(input.part);
      return { batchId, label: input.label };
    },
    onMutate: () => {
      goBack.reset();
      undoTakeBack.reset();
    },
    onSuccess: (result) => {
      if (result) setLastTakenBack(result);
    },
    meta: { showsOwnError: true },
  });

  const undoTakeBack = useMutation({
    mutationFn: async (batchId: string) => {
      await props.onUndoTakeBack?.(batchId);
    },
    onMutate: () => {
      goBack.reset();
      takeBack.reset();
    },
    onSuccess: () => {
      setLastTakenBack(null);
    },
    meta: { showsOwnError: true },
  });

  const removeVersion = useMutation({
    mutationFn: (version: PageRevision) => api.deletePageRevision(pageId, version.id),
    meta: { showsOwnError: true },
    onSuccess: (result) => {
      setVersionToRemove(null);
      setChosenId(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.pageRevisions(pageId) });
      setBackupNotice({
        id: result.revisionId,
        lead: "Removed that version from history.",
        localBackups: result.localBackups,
        offsiteBackupDir: result.offsiteBackupDir,
      });
    },
  });

  const busy =
    goBack.isPending || takeBack.isPending || undoTakeBack.isPending || removeVersion.isPending;

  const sectionLabel =
    effectiveMode === "diffNow"
      ? "Different from now"
      : effectiveMode === "full"
        ? "Full text of this version"
        : "What this version changed";

  return (
    <>
      <Dialog
        title="Versions"
        closeLabel="Close"
        wide
        busy={busy}
        onClose={onClose}
        actions={
          chosen && (
            <>
              <button
                type="button"
                onClick={() => void copyText(chosen.contentMd, "this version")}
                className={SECONDARY_BUTTON}
              >
                Copy
              </button>
              {!isLatest && (
                <>
                  <button
                    type="button"
                    aria-label="Remove this version from history"
                    disabled={busy}
                    onClick={() => {
                      removeVersion.reset();
                      setVersionToRemove(chosen);
                    }}
                    className={`${SECONDARY_BUTTON} text-danger`}
                  >
                    Remove from history
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => goBack.mutate(chosen)}
                    className={PRIMARY_BUTTON}
                  >
                    Go back to this version
                  </button>
                </>
              )}
            </>
          )
        }
      >
        {backupNotice && (
          <BackupNotice
            key={backupNotice.id}
            notice={backupNotice}
            onDismiss={() => setBackupNotice(null)}
          />
        )}
        {isError ? (
          <LoadError message="Could not load the versions." onRetry={() => void refetch()} />
        ) : isPending ? (
          <p className="text-sm text-ink-secondary">Loading...</p>
        ) : !chosen ? (
          <p className="text-sm text-ink-secondary">There are no saved versions yet.</p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-[11rem_minmax(0,1fr)]">
            <ul className="max-h-36 overflow-y-auto sm:max-h-[50dvh]">
              {versions.slice(0, MOST_SHOWN).map((version, at) => (
                <li key={version.id}>
                  <button
                    type="button"
                    aria-current={at === index}
                    onClick={() => setChosenId(version.id)}
                    className="block w-full rounded-md px-2.5 py-1.5 text-left text-xs -outline-offset-2 hover:bg-surface-hover aria-[current=true]:bg-surface-hover forced-colors:aria-[current=true]:bg-[Highlight] forced-colors:aria-[current=true]:text-[HighlightText] forced-colors:aria-[current=true]:[&_span]:text-[HighlightText]"
                  >
                    <span className="block text-ink-primary">
                      {formatMoment(version.createdAt)}
                    </span>
                    <span className="block truncate text-ink-secondary">
                      {actorName(version)}
                      {at === 0 && ", latest version"}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="flex min-w-0 flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <SegmentedControl
                  label="Show version as"
                  value={effectiveMode}
                  options={
                    isLatest
                      ? [
                          { value: "changes", label: "What it changed" },
                          { value: "full", label: "Full text" },
                        ]
                      : [
                          { value: "changes", label: "What it changed" },
                          { value: "diffNow", label: "Different from now" },
                          { value: "full", label: "Full text" },
                        ]
                  }
                  onChange={setViewMode}
                />
              </div>
              {lastTakenBack && props.onUndoTakeBack && (
                <div
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface-card px-3 py-1.5 text-xs text-ink-primary"
                >
                  <span>{lastTakenBack.label}</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => undoTakeBack.mutate(lastTakenBack.batchId)}
                    className={QUIET_BUTTON}
                  >
                    Undo
                  </button>
                </div>
              )}
              <section
                aria-label={sectionLabel}
                className="max-h-[50dvh] min-h-36 overflow-y-auto rounded-md border border-border-subtle bg-surface-base"
              >
                {effectiveMode === "changes" && (
                  <>
                    {before && before.title !== chosen.title && (
                      <p className="border-b border-border-subtle px-3 py-2 text-xs">
                        New title:{" "}
                        <del className="text-ink-muted">
                          <Bidi className="b4-bidi">{before.title}</Bidi>
                        </del>{" "}
                        <ins className="text-ink-primary no-underline">
                          <Bidi className="b4-bidi">{chosen.title}</Bidi>
                        </ins>
                      </p>
                    )}
                    {!before ? (
                      <p className="b4-bidi select-text px-3 py-2 text-xs whitespace-pre-wrap text-ink-primary">
                        {chosen.contentMd.trim() ? chosen.contentMd : "The page started empty."}
                      </p>
                    ) : before.contentMd === chosen.contentMd ? (
                      <p className="px-3 py-2 text-xs">The text stayed the same.</p>
                    ) : (
                      <TextChanges
                        key={chosen.id}
                        before={before.contentMd}
                        after={chosen.contentMd}
                      />
                    )}
                  </>
                )}

                {effectiveMode === "diffNow" && (
                  <>
                    {chosen.title !== currentTitle && (
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-3 py-2 text-xs">
                        <p className="min-w-0 flex-1">
                          Title:{" "}
                          <del className="text-ink-muted">
                            <Bidi className="b4-bidi">{currentTitle}</Bidi>
                          </del>{" "}
                          <ins className="text-ink-primary no-underline">
                            <Bidi className="b4-bidi">{chosen.title}</Bidi>
                          </ins>
                        </p>
                        {props.onTakeBackPart && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              takeBack.mutate({
                                versionId: chosen.id,
                                part: { title: chosen.title },
                                label: "Took the old title back.",
                              })
                            }
                            className={TAKE_BACK_BUTTON}
                          >
                            Take this back
                          </button>
                        )}
                      </div>
                    )}
                    {currentContentMd === chosen.contentMd ? (
                      <p className="px-3 py-2 text-xs">
                        {chosen.title === currentTitle
                          ? "This version matches the page now."
                          : "The text is the same as now."}
                      </p>
                    ) : (
                      <>
                        <p className="border-b border-border-subtle px-3 py-1.5 text-xs text-ink-muted">
                          Red lines are in the page now; green lines are from this version.
                        </p>
                        <TextChanges
                          key={`${chosen.id}-now`}
                          before={currentContentMd}
                          after={chosen.contentMd}
                          renderHunkAction={
                            props.onTakeBackPart
                              ? (hunk) => (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() =>
                                      takeBack.mutate({
                                        versionId: chosen.id,
                                        part: { hunk, baseContentMd: currentContentMd },
                                        label: "Took that part back.",
                                      })
                                    }
                                    className={TAKE_BACK_BUTTON}
                                  >
                                    Take this back
                                  </button>
                                )
                              : undefined
                          }
                        />
                      </>
                    )}
                  </>
                )}

                {effectiveMode === "full" && (
                  <>
                    <h3 className="b4-bidi border-b border-border-subtle px-3 py-2 text-xs font-semibold text-ink-primary">
                      {chosen.title}
                    </h3>
                    <div className="b4-bidi select-text break-words whitespace-pre-wrap px-3 py-2 text-xs leading-relaxed text-ink-primary">
                      {chosen.contentMd.trim() ? chosen.contentMd : "This version was empty."}
                    </div>
                  </>
                )}
              </section>
            </div>
          </div>
        )}
        {goBack.isError && (
          <p role="alert" className="text-danger">
            Could not go back to this version. {goBack.error.message}
          </p>
        )}
        {takeBack.isError && (
          <p role="alert" className="text-danger">
            Could not take that part back. {takeBack.error.message}
          </p>
        )}
        {undoTakeBack.isError && (
          <p role="alert" className="text-danger">
            Could not undo that change. {undoTakeBack.error.message}
          </p>
        )}
      </Dialog>
      {versionToRemove && (
        <Dialog
          title="Remove this version from history?"
          busy={removeVersion.isPending}
          onClose={() => setVersionToRemove(null)}
          actions={
            <button
              type="button"
              disabled={removeVersion.isPending}
              onClick={() => removeVersion.mutate(versionToRemove)}
              className={`${SECONDARY_BUTTON} text-danger`}
            >
              {removeVersion.isPending ? "Removing…" : "Remove from history"}
            </button>
          }
        >
          <p>
            This permanently deletes this older version of the page and any files that nothing else
            uses. It can't be undone.
          </p>
          {removeVersion.error && (
            <p role="alert" className="text-danger">
              {removeVersion.error.message}
            </p>
          )}
        </Dialog>
      )}
    </>
  );
}
