import type { ChangelogEntry, UpdateStatus } from "@b4work/contracts";
import { formatDisplayVersion } from "@b4work/contracts/updates";
import { countOf, formatByteSize } from "@b4work/contracts/words";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  AlertCircle,
  ArrowUpCircle,
  Check,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  Terminal,
} from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { api, explainError } from "../lib/api.ts";
import { formatHumanDateKey, formatMoment } from "../lib/date.ts";
import { useAppUpdate } from "../lib/useAppUpdate.ts";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { FIELD } from "../ui/fieldStyles.ts";
import { Switch } from "../ui/Switch.tsx";
import { SettingsCard } from "./SettingsCard.tsx";

const LazyMarkdownPreview = lazy(() =>
  import("../ui/MarkdownPreview.tsx").then((m) => ({ default: m.MarkdownPreview })),
);

const INITIAL_CHANGELOG_COUNT = 3;

export function AboutSettings() {
  const {
    data,
    update,
    changelog,
    isInstalling,
    installPhaseLabel,
    pendingReloadVersion,
    checkForUpdates,
    installUpdate,
    reloadNow,
    setUpdateInCache,
  } = useAppUpdate();

  const saveSettings = useMutation({
    mutationFn: api.updateUpdateSettings,
    onSuccess: ({ update: next }) => setUpdateInCache(next),
  });

  if (!data || !update) return null;

  const checkError = checkForUpdates.error ? explainError(checkForUpdates.error) : null;
  const installError = installUpdate.error
    ? explainError(installUpdate.error)
    : update.install.phase === "failed"
      ? update.install.error
      : null;
  const showUpdatePanel =
    Boolean(pendingReloadVersion) ||
    update.state === "update_available" ||
    isInstalling ||
    update.install.phase === "failed";

  return (
    <>
      <SettingsCard
        title="B4Work"
        description="Everything you make is kept on this computer. There is no account, and nothing is tracked."
        action={
          <div className="flex flex-wrap items-center gap-2">
            {pendingReloadVersion ? (
              <button type="button" onClick={reloadNow} className={PRIMARY_BUTTON}>
                <RefreshCw className="h-3.5 w-3.5" />
                Reload to v{pendingReloadVersion}
              </button>
            ) : isInstalling ? (
              <button type="button" disabled className={SECONDARY_BUTTON}>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {update.install.phase === "restarting" ? "Restarting…" : "Updating…"}
              </button>
            ) : (
              <button
                type="button"
                disabled={checkForUpdates.isPending}
                onClick={() => checkForUpdates.mutate()}
                className={SECONDARY_BUTTON}
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${checkForUpdates.isPending ? "animate-spin" : ""}`}
                />
                {checkForUpdates.isPending ? "Checking…" : "Check for updates"}
              </button>
            )}
          </div>
        }
      >
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2 text-xs">
          <dt className="text-ink-secondary">Version</dt>
          <dd className="flex flex-wrap items-center gap-2 text-ink-primary">
            <span className="font-mono">v{formatDisplayVersion(data.version, data.build)}</span>
            <UpdateBadge
              update={update}
              isInstalling={isInstalling}
              pendingReloadVersion={pendingReloadVersion}
            />
          </dd>
          {data.dataDir && (
            <>
              <dt className="text-ink-secondary">Data folder</dt>
              <dd className="break-all font-mono text-ink-primary">{data.dataDir}</dd>
            </>
          )}
          {data.storage && (
            <>
              <dt className="text-ink-secondary">Space used</dt>
              <dd className="text-ink-primary">
                Your items and pages: {formatByteSize(data.storage.databaseSizeBytes)}. Pictures and
                files: {formatByteSize(data.storage.totalFilesBytes)},{" "}
                {countOf(data.storage.fileCount, "file")}.{" "}
                <Link
                  to="/settings/$section"
                  params={{ section: "backups" }}
                  className="text-link hover:underline"
                >
                  Manage in Backups
                </Link>
              </dd>
            </>
          )}
          {update.checkedAt && (
            <>
              <dt className="text-ink-secondary">Last checked</dt>
              <dd className="text-ink-secondary">{formatMoment(update.checkedAt)}</dd>
            </>
          )}
        </dl>

        {(checkError ||
          ((update.state === "error" || update.state === "unavailable") && update.message)) && (
          <p
            role={checkError || update.state === "error" ? "alert" : "status"}
            className={`text-xs ${
              checkError || update.state === "error" ? "text-danger" : "text-ink-secondary"
            }`}
          >
            {checkError ?? update.message}
          </p>
        )}

        {showUpdatePanel && (
          <UpdatePanel
            update={update}
            isInstalling={isInstalling}
            installPhaseLabel={installPhaseLabel}
            installError={installError}
            pendingReloadVersion={pendingReloadVersion}
            onInstall={() => installUpdate.mutate()}
            onReload={reloadNow}
          />
        )}
      </SettingsCard>

      <UpdateSettingsCard
        update={update}
        saving={saveSettings.isPending}
        error={saveSettings.error ? explainError(saveSettings.error) : null}
        onSave={(patch, onDone) => saveSettings.mutate(patch, { onSuccess: onDone })}
      />

      {changelog.length > 0 && <ChangelogCard entries={changelog} currentVersion={data.version} />}
    </>
  );
}

function UpdateBadge(props: {
  update: UpdateStatus;
  isInstalling: boolean;
  pendingReloadVersion: string | null;
}) {
  const { update, isInstalling, pendingReloadVersion } = props;
  if (pendingReloadVersion) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-2xs font-medium text-emerald-300">
        <Check className="h-3 w-3" />v{pendingReloadVersion} ready
      </span>
    );
  }
  if (isInstalling) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-accent/15 px-2 py-0.5 text-2xs font-medium text-link">
        <Loader2 className="h-3 w-3 animate-spin" />
        {update.install.phase === "restarting" ? "Restarting" : "Updating"}
      </span>
    );
  }
  if (update.install.phase === "failed") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-danger/15 px-2 py-0.5 text-2xs font-medium text-danger">
        <AlertCircle className="h-3 w-3" />
        Update failed
      </span>
    );
  }
  if (update.state === "update_available" && update.latestVersion) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-accent/15 px-2 py-0.5 text-2xs font-medium text-link">
        <ArrowUpCircle className="h-3 w-3" />v{update.latestVersion} available
      </span>
    );
  }
  if (update.state === "up_to_date") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-2xs font-medium text-emerald-300">
        <Check className="h-3 w-3" />
        Up to date
      </span>
    );
  }
  return null;
}

function UpdatePanel(props: {
  update: UpdateStatus;
  isInstalling: boolean;
  installPhaseLabel: string;
  installError: string | null;
  pendingReloadVersion: string | null;
  onInstall: () => void;
  onReload: () => void;
}) {
  const { update, isInstalling, installPhaseLabel, installError, pendingReloadVersion } = props;
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  if (pendingReloadVersion) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3.5 text-xs">
        <div>
          <p className="font-semibold text-ink-primary">B4Work v{pendingReloadVersion} is ready</p>
          <p className="mt-0.5 text-ink-secondary">
            Reload once your unsaved edits are finished to switch to the new version.
          </p>
        </div>
        <button type="button" onClick={props.onReload} className={PRIMARY_BUTTON}>
          <RefreshCw className="h-3.5 w-3.5" />
          Reload now
        </button>
      </div>
    );
  }

  const copyCommand = async () => {
    if (!update.installCommand) return;
    try {
      await navigator.clipboard.writeText(update.installCommand);
      setCopied(true);
    } catch {
      // Clipboard may be unavailable outside a secure context
    }
  };

  const targetVersion = update.latestVersion ?? update.install.targetVersion;
  const publishedDate = update.publishedAt ? update.publishedAt.slice(0, 10) : null;
  const progress = update.install.progressPercent;

  return (
    <div className="space-y-3 rounded-xl border border-accent/35 bg-accent/10 p-3.5 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-semibold text-ink-primary">
            {isInstalling
              ? `Updating to B4Work ${targetVersion ?? ""}`.trim()
              : `B4Work ${targetVersion ?? ""} is available`.trim()}
          </p>
          {publishedDate && (
            <p className="mt-0.5 text-ink-secondary">
              Released {formatHumanDateKey(publishedDate)}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!isInstalling && update.install.supported && (
            <button type="button" onClick={props.onInstall} className={PRIMARY_BUTTON}>
              <Download className="h-3.5 w-3.5" />
              {installError
                ? "Retry update"
                : targetVersion
                  ? `Update to v${targetVersion}`
                  : "Update now"}
            </button>
          )}
          {!isInstalling && !update.install.supported && update.installCommand && (
            <button type="button" onClick={() => void copyCommand()} className={SECONDARY_BUTTON}>
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? "Copied" : "Copy update command"}
            </button>
          )}
          {update.releaseUrl && (
            <a
              href={update.releaseUrl}
              target="_blank"
              rel="noreferrer"
              className={update.install.supported ? SECONDARY_BUTTON : PRIMARY_BUTTON}
            >
              Open release
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          )}
        </div>
      </div>

      {isInstalling && (
        <output className="block space-y-2 rounded-lg bg-surface-base/70 p-3">
          <div className="flex items-center justify-between gap-2 font-medium text-ink-primary">
            <span className="flex items-center gap-2">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-link" />
              {update.install.phase === "downloading" && progress !== null
                ? `Downloading ${targetVersion ? `v${targetVersion}` : "update"}…`
                : installPhaseLabel || "Updating B4Work…"}
            </span>
            {progress !== null && <span className="font-mono text-ink-secondary">{progress}%</span>}
          </div>
          <progress
            aria-label="Update progress"
            value={progress ?? undefined}
            max={100}
            className="sr-only"
          />
          <div
            aria-hidden="true"
            className="h-1.5 w-full overflow-hidden rounded-full bg-surface-card"
          >
            <div
              className={`h-full rounded-full bg-accent transition-[width] duration-300 ${
                progress === null ? "w-2/3 animate-pulse" : ""
              }`}
              style={progress !== null ? { width: `${progress}%` } : undefined}
            />
          </div>
          <p className="text-ink-secondary">
            A verified backup of your data is made first. This window reloads automatically once the
            new version answers.
          </p>
        </output>
      )}

      {!isInstalling && installError && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-danger/40 bg-danger/10 p-3 text-ink-primary"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-danger" />
          <div className="min-w-0 space-y-1">
            <p className="font-medium text-danger">Update did not finish</p>
            <p className="break-words text-ink-secondary">{installError}</p>
          </div>
        </div>
      )}

      {!isInstalling && update.install.supported && !installError && (
        <p className="text-ink-secondary">
          Downloads the release, backs up your data, installs the update, and reloads. If anything
          goes wrong, your previous version comes back automatically.
        </p>
      )}

      {!isInstalling && !update.install.supported && update.install.unsupportedReason && (
        <p className="text-ink-secondary">{update.install.unsupportedReason}</p>
      )}

      {update.notesMd && (
        <div className="space-y-1.5">
          <p className="font-medium text-ink-primary">Release notes</p>
          <div className="max-h-64 overflow-y-auto rounded-lg border border-border-subtle bg-surface-base/80 p-3 text-xs text-ink-secondary">
            <Suspense fallback={null}>
              <LazyMarkdownPreview markdown={update.notesMd} linkRemoteImages />
            </Suspense>
          </div>
        </div>
      )}

      {update.installCommand &&
        (update.install.supported ? (
          <details className="pt-0.5">
            <summary className="inline-flex cursor-pointer items-center gap-1.5 font-medium text-ink-secondary hover:text-ink-primary">
              <Terminal className="h-3.5 w-3.5" />
              Or update in a terminal
            </summary>
            <div className="mt-2 space-y-1.5">
              <div className="flex items-center gap-2">
                <pre className="min-w-0 flex-1 overflow-x-auto rounded-md border border-border-subtle bg-surface-base px-2.5 py-2 font-mono text-2xs text-ink-primary">
                  <code>{update.installCommand}</code>
                </pre>
                <button
                  type="button"
                  onClick={() => void copyCommand()}
                  className={SECONDARY_BUTTON}
                >
                  {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
          </details>
        ) : (
          <div className="space-y-1">
            <pre className="overflow-x-auto rounded-md border border-border-subtle bg-surface-base px-2.5 py-2 font-mono text-2xs text-ink-primary">
              <code>{update.installCommand}</code>
            </pre>
            <p className="text-ink-secondary">
              Run this in a terminal to update. Your data stays as it is, and a backup is made
              first.
            </p>
          </div>
        ))}
    </div>
  );
}

function UpdateSettingsCard(props: {
  update: UpdateStatus;
  saving: boolean;
  error: string | null;
  onSave: (patch: { autoCheck?: boolean; repository?: string | null }, onDone?: () => void) => void;
}) {
  const { update } = props;
  const [editingRepo, setEditingRepo] = useState(false);
  const [repoInput, setRepoInput] = useState(update.repository ?? "");

  useEffect(() => {
    if (!editingRepo) setRepoInput(update.repository ?? "");
  }, [editingRepo, update.repository]);

  const showEditor = editingRepo || !update.repository;

  return (
    <SettingsCard
      title="Check for updates automatically"
      description="Checks GitHub Releases at most once every 6 hours while B4Work is open. Off by default."
      action={
        <Switch
          checked={update.autoCheck}
          disabled={props.saving}
          label="Check for updates automatically"
          onChange={(autoCheck) => props.onSave({ autoCheck })}
        />
      }
    >
      <div className="border-t border-border-subtle pt-3 text-xs">
        {!showEditor ? (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="text-ink-secondary">Release source</span>
                <code className="truncate rounded bg-surface-card px-1.5 py-0.5 font-mono text-2xs text-ink-primary">
                  {update.repository}
                </code>
              </div>
              <div className="flex items-center gap-1">
                {update.repositorySource === "setting" && (
                  <button
                    type="button"
                    disabled={props.saving}
                    onClick={() => props.onSave({ repository: null })}
                    className={QUIET_BUTTON}
                  >
                    Use default
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setRepoInput(update.repository ?? "");
                    setEditingRepo(true);
                  }}
                  className={QUIET_BUTTON}
                >
                  Change
                </button>
              </div>
            </div>
            {update.repositorySource === "setting" && (
              <p className="text-ink-muted">
                Custom release repositories use the terminal command instead of one-click updates.
              </p>
            )}
          </div>
        ) : (
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              props.onSave({ repository: repoInput.trim() || null }, () => setEditingRepo(false));
            }}
          >
            <label htmlFor="b4-update-repo" className="block text-ink-secondary">
              GitHub release repository
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="b4-update-repo"
                type="text"
                value={repoInput}
                onChange={(e) => setRepoInput(e.target.value)}
                placeholder="owner/repo"
                className={`${FIELD} max-w-xs font-mono`}
              />
              <button type="submit" disabled={props.saving} className={SECONDARY_BUTTON}>
                Save
              </button>
              {update.repository && (
                <button
                  type="button"
                  onClick={() => {
                    setRepoInput(update.repository ?? "");
                    setEditingRepo(false);
                  }}
                  className={QUIET_BUTTON}
                >
                  Cancel
                </button>
              )}
            </div>
          </form>
        )}
        {props.error && (
          <p role="alert" className="mt-2 text-danger">
            {props.error}
          </p>
        )}
      </div>
    </SettingsCard>
  );
}

function ChangelogCard(props: { entries: readonly ChangelogEntry[]; currentVersion: string }) {
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? props.entries : props.entries.slice(0, INITIAL_CHANGELOG_COUNT);
  const hiddenCount = props.entries.length - visible.length;

  return (
    <SettingsCard
      title="What's new"
      description="Changes shipped in this version and earlier releases."
      action={
        props.entries.length > 1 ? (
          <span className="rounded-full bg-surface-card px-2 py-0.5 text-2xs text-ink-muted">
            {props.entries.length} {props.entries.length === 1 ? "release" : "releases"}
          </span>
        ) : undefined
      }
    >
      <div className="divide-y divide-border-subtle">
        {visible.map((entry) => {
          const isCurrent = entry.version === props.currentVersion;
          return (
            <article key={entry.version} className="space-y-2.5 py-3.5 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="inline-flex items-center rounded-md border border-border-subtle bg-surface-card px-2 py-0.5 font-mono text-xs font-semibold text-ink-primary">
                    {entry.version === "Unreleased" ? "Unreleased" : `v${entry.version}`}
                  </h3>
                  {isCurrent && (
                    <span className="rounded-full bg-accent/15 px-2 py-0.5 text-2xs font-medium text-link">
                      Current
                    </span>
                  )}
                </div>
                {entry.date && (
                  <time dateTime={entry.date} className="text-xs text-ink-muted">
                    {formatHumanDateKey(entry.date)}
                  </time>
                )}
              </div>
              <div className="text-xs leading-relaxed text-ink-secondary">
                <Suspense fallback={null}>
                  <LazyMarkdownPreview markdown={entry.notesMd} linkRemoteImages />
                </Suspense>
              </div>
            </article>
          );
        })}
      </div>
      {(hiddenCount > 0 || showAll) && props.entries.length > INITIAL_CHANGELOG_COUNT && (
        <div className="pt-1">
          <button
            type="button"
            onClick={() => setShowAll((prev) => !prev)}
            className={SECONDARY_BUTTON}
          >
            {showAll ? "Show fewer releases" : `Show earlier releases (${hiddenCount})`}
          </button>
        </div>
      )}
    </SettingsCard>
  );
}
