import type { BackupInfo, BootstrapPayload, LastRestore, PresetId } from "@b4work/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FolderSearch } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { holdRestoreReload } from "../lib/useLiveSync.ts";
import { BrowseBackupsPanel } from "../settings/BrowseBackupsPanel.tsx";
import { RestoreBackupDialog } from "../settings/RestoreBackupDialog.tsx";
import { RestoreNotBroughtAlongNotice } from "../settings/RestoreNotice.tsx";
import { BrandMark } from "../ui/BrandMark.tsx";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { ChoiceCard } from "../ui/ChoiceCard.tsx";

/** Sets up a new workspace. The app needs one, so this can't be closed without an answer. */
export function WelcomeDialog(props: {
  bootstrap: BootstrapPayload;
  onDone: (next: BootstrapPayload) => void;
}) {
  const queryClient = useQueryClient();
  const [presetId, setPresetId] = useState<PresetId>("custom");
  const [addSpaces, setAddSpaces] = useState(true);
  const [addSample, setAddSample] = useState(false);
  const [autoCheckUpdates, setAutoCheckUpdates] = useState(false);
  const [mode, setMode] = useState<"setup" | "browse" | "restored">("setup");
  const [restoring, setRestoring] = useState<{
    backup: BackupInfo;
    moment: string;
    browseDir: string;
  } | null>(null);
  const [restored, setRestored] = useState<LastRestore | null>(null);
  const ref = useRef<HTMLDialogElement | null>(null);

  const show = () => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  };
  useEffect(show, []);

  const holdReload = restoring !== null || mode === "restored";
  useEffect(() => {
    if (!holdReload) return;
    return holdRestoreReload();
  }, [holdReload]);

  const offsiteQuery = useQuery({
    queryKey: queryKeys.backupOffsite(),
    queryFn: () => api.getBackupOffsite(),
    enabled: mode === "browse",
  });
  const offsite = offsiteQuery.data?.offsite;

  const setUp = useMutation({
    mutationFn: () =>
      api.completeOnboarding({
        presetId,
        seedStarterSpaces: addSpaces,
        addSample,
        autoCheckUpdates,
      }),
    meta: { showsOwnError: true },
    onSuccess: ({ bootstrap }) => {
      props.onDone(bootstrap);
      return queryClient.invalidateQueries();
    },
  });

  return (
    <>
      <dialog
        ref={ref}
        aria-labelledby="welcome-title"
        onCancel={(e) => e.preventDefault()}
        onClose={show}
        className="m-auto max-h-[92dvh] w-[calc(100vw-2rem)] max-w-2xl overflow-y-auto rounded-xl border border-border-strong bg-surface-elevated p-6 text-ink-primary shadow-2xl backdrop:bg-black/60"
      >
        {mode === "restored" && restored ? (
          <div className="space-y-4">
            <div className="flex items-center gap-3">
              <BrandMark className="h-9 w-9 shrink-0" />
              <div>
                <h1 id="welcome-title" className="text-lg font-semibold">
                  Backup restored
                </h1>
                <p className="text-sm text-ink-secondary">
                  Your Spaces, items, pages, and files are here.
                </p>
              </div>
            </div>
            <p className="rounded-md bg-surface-card px-3.5 py-3 text-xs leading-relaxed text-ink-secondary">
              <RestoreNotBroughtAlongNotice
                notBroughtAlong={restored.notBroughtAlong}
                reloadLinks
              />
            </p>
            <div className="flex justify-end border-t border-border-subtle pt-4">
              <button
                type="button"
                onClick={() => window.location.reload()}
                className={PRIMARY_BUTTON}
              >
                Open B4Work
              </button>
            </div>
          </div>
        ) : mode === "browse" ? (
          <div className="space-y-4">
            <div className="flex items-center gap-3">
              <BrandMark className="h-9 w-9 shrink-0" />
              <div>
                <h1 id="welcome-title" className="text-lg font-semibold">
                  Restore a backup
                </h1>
                <p className="text-sm text-ink-secondary">
                  Find backups from another computer without copying this empty workspace into that
                  folder.
                </p>
              </div>
            </div>
            <BrowseBackupsPanel
              destinations={offsite?.destinations ?? []}
              canPickFolder={offsite?.canPickFolder ?? false}
              onRestore={(backup, moment, browseDir) => setRestoring({ backup, moment, browseDir })}
            />
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-4">
              <button type="button" onClick={() => setMode("setup")} className={SECONDARY_BUTTON}>
                Back
              </button>
              <Link
                to="/settings/$section"
                params={{ section: "backups" }}
                className="text-xs text-ink-secondary underline underline-offset-2 hover:text-ink-primary"
              >
                Open Backups settings
              </Link>
            </div>
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setUp.mutate();
            }}
          >
            <div className="flex items-center gap-3">
              <BrandMark className="h-9 w-9 shrink-0" />
              <div>
                <h1 id="welcome-title" className="text-lg font-semibold">
                  Welcome to B4Work
                </h1>
                <p className="text-sm text-ink-secondary">
                  What do you want to use it for? You can change this at any time.
                </p>
              </div>
            </div>

            <fieldset className="mt-5 grid gap-2.5 sm:grid-cols-2">
              <legend className="sr-only">What to start with</legend>
              {props.bootstrap.presets.map((preset) => (
                <ChoiceCard
                  key={preset.id}
                  name="preset"
                  title={
                    <>
                      {preset.name}
                      {preset.id === "custom" && (
                        <span className="ml-2 rounded bg-accent/20 px-1.5 py-0.5 text-2xs text-indigo-300">
                          Recommended
                        </span>
                      )}
                    </>
                  }
                  description={preset.description}
                  checked={presetId === preset.id}
                  onSelect={() => setPresetId(preset.id)}
                />
              ))}
            </fieldset>

            <div className="mt-5 space-y-3">
              <Extra
                title="Add two Spaces, Personal and Work"
                description="A Space keeps what belongs together in one place. You can rename or remove them."
                checked={addSpaces}
                onChange={setAddSpaces}
              />
              <Extra
                title="Add a sample project"
                description="Examples to look around in. You can remove them all with one click."
                checked={addSample}
                onChange={setAddSample}
              />
              <Extra
                title="Check for updates automatically"
                description="Asks GitHub for new versions of B4Work from time to time. Off by default; you can change this in Settings → About."
                checked={autoCheckUpdates}
                onChange={setAutoCheckUpdates}
              />
            </div>

            {setUp.error && (
              <p role="alert" className="mt-4 text-sm text-danger">
                That didn't work: {setUp.error.message}
              </p>
            )}

            <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-4">
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => setMode("browse")}
                  className={SECONDARY_BUTTON}
                >
                  <FolderSearch className="h-3.5 w-3.5" />
                  Find backups in a folder…
                </button>
                <Link
                  to="/settings/$section"
                  params={{ section: "backups" }}
                  className="text-xs text-ink-secondary underline underline-offset-2 hover:text-ink-primary"
                >
                  Restore a backup instead
                </Link>
              </div>
              <button type="submit" disabled={setUp.isPending} className={PRIMARY_BUTTON}>
                {setUp.isPending ? "Setting up…" : "Get started"}
              </button>
            </div>
          </form>
        )}
      </dialog>
      {restoring && (
        <RestoreBackupDialog
          backup={restoring.backup}
          moment={restoring.moment}
          browseDir={restoring.browseDir}
          onRestored={(nextRestore) => {
            setRestoring(null);
            setRestored(nextRestore);
            setMode("restored");
          }}
          onClose={() => setRestoring(null)}
        />
      )}
    </>
  );
}

function Extra(props: {
  title: string;
  description: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer gap-3">
      <input
        type="checkbox"
        checked={props.checked}
        onChange={(e) => props.onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
      />
      <span>
        <span className="block text-sm">{props.title}</span>
        <span className="mt-0.5 block text-xs text-ink-secondary">{props.description}</span>
      </span>
    </label>
  );
}
