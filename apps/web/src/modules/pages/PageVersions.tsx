import type { PageRevision } from "@b4work/contracts";
import { actorName } from "@b4work/contracts/agents";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { BackupNotice, type BackupNoticeInfo } from "../../history/BackupNotice.tsx";
import { api } from "../../lib/api.ts";
import { formatMoment } from "../../lib/date.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useCopyText } from "../../lib/useCopyText.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { Dialog } from "../../ui/Dialog.tsx";
import { LoadError } from "../../ui/LoadError.tsx";
import { TextChanges } from "./TextChanges.tsx";

const MOST_SHOWN = 50;

/** The versions of a page: what each one changed, and a way back to it. */
export function PageVersions(props: {
  pageId: string;
  onGoBack: (version: PageRevision) => Promise<void>;
  onClose: () => void;
}) {
  const { pageId, onClose } = props;
  const queryClient = useQueryClient();
  const copyText = useCopyText();
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [versionToRemove, setVersionToRemove] = useState<PageRevision | null>(null);
  const [backupNotice, setBackupNotice] = useState<BackupNoticeInfo | null>(null);
  const { data, isError, refetch } = useQuery({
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

  const goBack = useMutation({
    mutationFn: props.onGoBack,
    onSuccess: onClose,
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

  const busy = goBack.isPending || removeVersion.isPending;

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
              {index > 0 && (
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
        ) : !chosen ? (
          <p>Loading...</p>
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
            <section
              aria-label="What this version changed"
              className="max-h-[50dvh] min-h-36 overflow-y-auto rounded-md border border-border-subtle bg-surface-base"
            >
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
                <p className="b4-bidi px-3 py-2 text-xs whitespace-pre-wrap text-ink-primary">
                  {chosen.contentMd.trim() ? chosen.contentMd : "The page started empty."}
                </p>
              ) : before.contentMd === chosen.contentMd ? (
                <p className="px-3 py-2 text-xs">The text stayed the same.</p>
              ) : (
                <TextChanges key={chosen.id} before={before.contentMd} after={chosen.contentMd} />
              )}
            </section>
          </div>
        )}
        {goBack.isError && (
          <p role="alert" className="text-danger">
            Could not go back to this version. {goBack.error.message}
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
