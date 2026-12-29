import type {
  BootstrapPayload,
  FileStorageSummary,
  FileUsageRef,
  ModuleId,
  StoredFileEntry,
} from "@b4work/contracts";
import { fileEnding, isPicture } from "@b4work/contracts/files";
import { countOf, formatByteSize } from "@b4work/contracts/words";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FileText, Image } from "lucide-react";
import { useMemo, useState } from "react";
import { api } from "../lib/api.ts";
import { formatSinceDate, getLocalDateKey, useTodayDateKey } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useToast } from "../lib/toast.tsx";
import { Bidi } from "../ui/BidiText.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { SettingsCard } from "./SettingsCard.tsx";

const ROWS_AT_FIRST = 8;

type FileFilter = "all" | "unused";

function formatFileDay(iso: string, todayKey: string): string {
  const moment = new Date(iso);
  if (Number.isNaN(moment.getTime())) return "";
  const dateKey = getLocalDateKey(moment);
  if (dateKey === todayKey) return "Today";
  const yesterday = new Date(`${todayKey}T12:00`);
  yesterday.setDate(yesterday.getDate() - 1);
  if (dateKey === getLocalDateKey(yesterday)) return "Yesterday";
  return formatSinceDate(dateKey, todayKey);
}

function fileMonthSearchText(iso: string): string {
  const moment = new Date(iso);
  if (Number.isNaN(moment.getTime())) return "";
  return moment.toLocaleDateString(undefined, {
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

function displayFileName(file: StoredFileEntry): string {
  if (file.name) return file.name;
  const ending = fileEnding(file.storedName);
  const kind = isPicture(file.storedName) ? "Unnamed picture" : "Unnamed file";
  return ending ? `${kind} (${ending})` : kind;
}

function matchesSearch(file: StoredFileEntry, query: string, todayKey: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystacks = [
    displayFileName(file),
    file.storedName,
    formatFileDay(file.addedAt, todayKey),
    fileMonthSearchText(file.addedAt),
    ...file.usages.flatMap((u) => [u.title, u.spaceName ?? ""]),
  ];
  return haystacks.some((part) => part.toLowerCase().includes(needle));
}

export function FilesStorageCard(props: {
  storage: FileStorageSummary;
  bootstrap?: BootstrapPayload;
  onOpenItem?: (itemId: string) => void;
  onOpenPage?: (pageId: string, spaceId?: string | null) => void;
}) {
  const { storage } = props;
  const todayKey = useTodayDateKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [filter, setFilter] = useState<FileFilter>("all");
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [confirmingCleanup, setConfirmingCleanup] = useState(false);

  const cleanup = useMutation({
    mutationFn: () => api.cleanupUnusedFiles(),
    meta: { showsOwnError: true },
    onSuccess: (res) => {
      setConfirmingCleanup(false);
      setFilter("all");
      queryClient.setQueryData(queryKeys.fileStorage(), { storage: res.storage });
      void queryClient.invalidateQueries({ queryKey: queryKeys.backupOffsite() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.about() });
      toast.push({
        tone: "success",
        message:
          res.deletedCount > 0
            ? `Deleted ${countOf(res.deletedCount, "unused file")} (${formatByteSize(res.freedBytes)})`
            : "No unused files needed to be deleted",
      });
    },
  });

  const activeFilter: FileFilter = storage.unusedCount > 0 ? filter : "all";
  const filteredFiles = useMemo(() => {
    return storage.files.filter((file) => {
      if (activeFilter === "unused" && file.status !== "unused") return false;
      return matchesSearch(file, search, todayKey);
    });
  }, [storage.files, activeFilter, search, todayKey]);

  const shownFiles = showAll ? filteredFiles : filteredFiles.slice(0, ROWS_AT_FIRST);

  return (
    <SettingsCard
      title="Space used"
      description="Pictures and files are kept in the files folder beside your database. The same file is stored only once, wherever you use it."
    >
      <p className="text-sm text-ink-primary">
        Your items and pages:{" "}
        <span className="font-medium tabular-nums">
          {formatByteSize(storage.databaseSizeBytes)}
        </span>
        . Pictures and files:{" "}
        <span className="font-medium tabular-nums">{formatByteSize(storage.totalBytes)}</span>,{" "}
        {countOf(storage.fileCount, "file")}.
      </p>

      {storage.unusedCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border-subtle bg-surface-card px-3.5 py-2.5 text-xs">
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="font-medium text-ink-primary tabular-nums">
              Not used any more: {countOf(storage.unusedCount, "file")},{" "}
              {formatByteSize(storage.unusedBytes)}
            </p>
            <p className="text-ink-secondary">
              In no text, older page version, Trash, or change that can still be undone, and added
              more than {storage.unusedMinAgeDays} days ago.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              cleanup.reset();
              setConfirmingCleanup(true);
            }}
            className={`${SECONDARY_BUTTON} shrink-0 text-danger`}
          >
            Delete unused files…
          </button>
        </div>
      )}

      {storage.recentUnusedCount > 0 && (
        <p className="text-xs text-ink-secondary">
          {storage.unusedCount > 0
            ? countOf(storage.recentUnusedCount, "other unused file")
            : countOf(storage.recentUnusedCount, "unused file")}{" "}
          ({formatByteSize(storage.recentUnusedBytes)}){" "}
          {storage.recentUnusedCount === 1 ? "was" : "were"} added in the last{" "}
          {storage.unusedMinAgeDays} days and {storage.recentUnusedCount === 1 ? "is" : "are"} kept
          for now in case a recent backup needs {storage.recentUnusedCount === 1 ? "it" : "them"}.
        </p>
      )}

      {storage.files.length > 0 && (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-ink-secondary">Largest files first</p>
            <div className="flex flex-wrap items-center gap-2">
              {storage.unusedCount > 0 && (
                <SegmentedControl<FileFilter>
                  label="Which files to show"
                  value={activeFilter}
                  onChange={(next) => {
                    setFilter(next);
                    setShowAll(false);
                  }}
                  options={[
                    { value: "all", label: "All" },
                    { value: "unused", label: "Not used any more" },
                  ]}
                />
              )}
              {storage.files.length > 1 && (
                <input
                  type="search"
                  aria-label="Filter files"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setShowAll(false);
                  }}
                  placeholder="Find by name, month, item, or page…"
                  className={`${FIELD} w-64 max-w-full`}
                />
              )}
            </div>
          </div>

          {filteredFiles.length === 0 ? (
            <p className="text-xs text-ink-secondary">No files match that filter.</p>
          ) : (
            <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle">
              {shownFiles.map((file) => {
                const label = displayFileName(file);
                const Icon = isPicture(file.storedName) ? Image : FileText;
                return (
                  <li key={file.storedName} className="space-y-1 px-3.5 py-2.5">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <a
                        href={file.address}
                        target="_blank"
                        rel="noreferrer"
                        title={file.name ?? file.storedName}
                        className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-xs text-sm font-medium text-ink-primary hover:text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <Icon className="h-3.5 w-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
                        <span className="truncate">
                          <Bidi>{label}</Bidi>
                        </span>
                      </a>
                      <span className="shrink-0 text-xs text-ink-secondary tabular-nums">
                        {formatByteSize(file.sizeBytes)} · {formatFileDay(file.addedAt, todayKey)}
                      </span>
                    </div>
                    <FileUsageLine
                      file={file}
                      bootstrap={props.bootstrap}
                      unusedMinAgeDays={storage.unusedMinAgeDays}
                      onOpenItem={props.onOpenItem}
                      onOpenPage={props.onOpenPage}
                    />
                  </li>
                );
              })}
            </ul>
          )}

          {filteredFiles.length > shownFiles.length && (
            <button type="button" onClick={() => setShowAll(true)} className={SECONDARY_BUTTON}>
              Show all {filteredFiles.length}
            </button>
          )}
        </div>
      )}

      {confirmingCleanup && (
        <Dialog
          title={`Delete ${countOf(storage.unusedCount, "unused file")}?`}
          busy={cleanup.isPending}
          onClose={() => setConfirmingCleanup(false)}
          actions={
            <button
              type="button"
              disabled={cleanup.isPending}
              onClick={() => cleanup.mutate()}
              className={`${SECONDARY_BUTTON} text-danger`}
            >
              {cleanup.isPending ? "Deleting…" : `Delete ${countOf(storage.unusedCount, "file")}`}
            </button>
          }
        >
          <p>
            This deletes {countOf(storage.unusedCount, "file")} (
            {formatByteSize(storage.unusedBytes)}) from this computer. None of them are used in any
            item, page, comment, template, older page version, Trash, or change that can still be
            undone, and all were added more than {storage.unusedMinAgeDays} days ago.
          </p>
          <p>
            This can't be undone. Older backups on this computer share this files folder, so
            restoring an older backup will miss these pictures and files.
          </p>
          {storage.offsiteBackupDir && (
            <p>Copies already in your other backup folder stay there.</p>
          )}
          {cleanup.error && (
            <p role="alert" className="text-danger">
              {cleanup.error.message}
            </p>
          )}
        </Dialog>
      )}
    </SettingsCard>
  );
}

function FileUsageLine(props: {
  file: StoredFileEntry;
  bootstrap?: BootstrapPayload;
  unusedMinAgeDays: number;
  onOpenItem?: (itemId: string) => void;
  onOpenPage?: (pageId: string, spaceId?: string | null) => void;
}) {
  const { file } = props;
  if (file.usages.length === 0) {
    if (file.status === "undo_history") {
      return <p className="text-xs text-ink-muted">Kept for Undo</p>;
    }
    if (file.status === "unused") {
      return <p className="text-xs text-warning">Not used any more</p>;
    }
    return (
      <p className="text-xs text-ink-muted">Not used (kept for {props.unusedMinAgeDays} days)</p>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-secondary">
      <span>Used in:</span>
      {file.usages.map((usage, index) => (
        <span key={`${usage.kind}:${usage.id}`} className="inline-flex items-center gap-1">
          {index > 0 && <span aria-hidden="true">·</span>}
          <UsageTarget
            usage={usage}
            bootstrap={props.bootstrap}
            onOpenItem={props.onOpenItem}
            onOpenPage={props.onOpenPage}
          />
        </span>
      ))}
    </div>
  );
}

function isGlobalModuleEnabled(bootstrap: BootstrapPayload | undefined, id: ModuleId): boolean {
  if (!bootstrap) return true;
  return bootstrap.modules.some(
    (m) => m.manifest.id === id && m.globalMode === "enabled" && m.effectiveEnabled,
  );
}

function isSpaceModuleEnabled(
  bootstrap: BootstrapPayload | undefined,
  usage: Pick<FileUsageRef, "spaceId" | "spaceSlug">,
  id: ModuleId,
): boolean {
  if (!usage.spaceSlug) return false;
  if (!bootstrap) return true;
  const entry = bootstrap.spaces.find(
    ({ space }) =>
      (usage.spaceId ? space.id === usage.spaceId : false) || space.slug === usage.spaceSlug,
  );
  return Boolean(entry?.modules?.some((m) => m.manifest.id === id && m.effectiveEnabled));
}

const LINK_STYLE =
  "rounded-xs text-left text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent";

function UsageTarget(props: {
  usage: FileUsageRef;
  bootstrap?: BootstrapPayload;
  onOpenItem?: (itemId: string) => void;
  onOpenPage?: (pageId: string, spaceId?: string | null) => void;
}) {
  const { usage, bootstrap } = props;
  const spaceSuffix = usage.spaceName ? ` (${usage.spaceName})` : "";

  if (usage.inTrash) {
    const prefix = usage.kind === "page_revision" ? "Older version of " : "";
    return (
      <Link to="/activity" search={{ section: "trash" }} className={LINK_STYLE}>
        {prefix}
        <Bidi>{usage.title}</Bidi> (in Trash)
      </Link>
    );
  }

  if (usage.kind === "item") {
    const qualifiers = [
      usage.inComment ? "comment" : null,
      usage.archived ? "archived" : null,
      usage.spaceName ?? null,
    ].filter(Boolean);
    const suffix = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";
    return (
      <button type="button" onClick={() => props.onOpenItem?.(usage.id)} className={LINK_STYLE}>
        <Bidi>{usage.title}</Bidi>
        {suffix}
      </button>
    );
  }

  if (usage.kind === "page") {
    return (
      <button
        type="button"
        onClick={() => props.onOpenPage?.(usage.id, usage.spaceId)}
        className={LINK_STYLE}
      >
        <Bidi>{usage.title}</Bidi>
        {spaceSuffix}
      </button>
    );
  }

  if (usage.kind === "page_revision") {
    return (
      <button
        type="button"
        onClick={() => props.onOpenPage?.(usage.id, usage.spaceId)}
        className={LINK_STYLE}
      >
        Older version of <Bidi>{usage.title}</Bidi>
        {spaceSuffix}
      </button>
    );
  }

  if (usage.kind === "item_template") {
    if (usage.spaceSlug) {
      return (
        <Link
          to="/s/$slug/settings/$section"
          params={{ slug: usage.spaceSlug, section: "templates" }}
          className={LINK_STYLE}
        >
          Template: <Bidi>{usage.title}</Bidi>
          {spaceSuffix}
        </Link>
      );
    }
    return (
      <span>
        Template: <Bidi>{usage.title}</Bidi>
        {spaceSuffix}
      </span>
    );
  }

  if (usage.kind === "page_template") {
    if (isGlobalModuleEnabled(bootstrap, "pages")) {
      return (
        <Link to="/pages" className={LINK_STYLE}>
          Page template: <Bidi>{usage.title}</Bidi>
        </Link>
      );
    }
    return (
      <span>
        Page template: <Bidi>{usage.title}</Bidi>
      </span>
    );
  }

  if (usage.kind === "space" && usage.spaceSlug) {
    return (
      <Link to="/s/$slug" params={{ slug: usage.spaceSlug }} className={LINK_STYLE}>
        Space: <Bidi>{usage.title}</Bidi>
      </Link>
    );
  }

  if (usage.kind === "proposal") {
    if (isGlobalModuleEnabled(bootstrap, "agents")) {
      return (
        <Link to="/agents" className={LINK_STYLE}>
          Approval: <Bidi>{usage.title}</Bidi>
          {spaceSuffix}
        </Link>
      );
    }
    if (usage.spaceSlug && isSpaceModuleEnabled(bootstrap, usage, "agents")) {
      return (
        <Link
          to="/s/$slug"
          params={{ slug: usage.spaceSlug }}
          search={{ view: "agents" }}
          className={LINK_STYLE}
        >
          Approval: <Bidi>{usage.title}</Bidi>
          {spaceSuffix}
        </Link>
      );
    }
    return (
      <span>
        Approval: <Bidi>{usage.title}</Bidi>
        {spaceSuffix}
      </span>
    );
  }

  if (usage.kind === "habit") {
    if (isGlobalModuleEnabled(bootstrap, "habits")) {
      return (
        <Link to="/habits" search={{ habit: usage.id }} className={LINK_STYLE}>
          Habit: <Bidi>{usage.title}</Bidi>
          {spaceSuffix}
        </Link>
      );
    }
    if (usage.spaceSlug && isSpaceModuleEnabled(bootstrap, usage, "habits")) {
      return (
        <Link
          to="/s/$slug"
          params={{ slug: usage.spaceSlug }}
          search={{ view: "habits", habit: usage.id }}
          className={LINK_STYLE}
        >
          Habit: <Bidi>{usage.title}</Bidi>
          {spaceSuffix}
        </Link>
      );
    }
    return (
      <span>
        Habit: <Bidi>{usage.title}</Bidi>
        {spaceSuffix}
      </span>
    );
  }

  if (usage.kind === "cycle") {
    if (usage.spaceSlug && isSpaceModuleEnabled(bootstrap, usage, "cycles")) {
      return (
        <Link
          to="/s/$slug"
          params={{ slug: usage.spaceSlug }}
          search={{ view: "cycles", cycle: usage.id }}
          className={LINK_STYLE}
        >
          Cycle: <Bidi>{usage.title}</Bidi>
          {spaceSuffix}
        </Link>
      );
    }
    return (
      <span>
        Cycle: <Bidi>{usage.title}</Bidi>
        {spaceSuffix}
      </span>
    );
  }

  return (
    <span>
      <Bidi>{usage.title}</Bidi>
      {spaceSuffix}
    </span>
  );
}
