import type {
  VaultMirrorConflict,
  VaultMirrorExportResult,
  VaultMirrorImportResult,
} from "@b4work/contracts";
import { countOf, describeCounts } from "@b4work/contracts/words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useToast } from "../lib/toast.tsx";
import { useSafeUndo } from "../lib/useItemMutations.ts";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { SettingsCard } from "./SettingsCard.tsx";

const SUGGESTED_FOLDER = "~/Documents/B4Work-Vault";

type WriteOptions = { overwriteDirty?: boolean; onlyFiles?: string[]; dryRun?: boolean };
type ReadOptions = {
  force?: boolean;
  onlyFiles?: string[];
  dryRun?: boolean;
  importNewPages?: boolean;
};

export function MarkdownFolderCard() {
  const config = useQuery({
    queryKey: queryKeys.mirrorConfig(),
    queryFn: () => api.getVaultMirrorConfig(),
  });
  return (
    <SettingsCard
      title="Markdown folder"
      description="Keeps your pages and items as Markdown files too, with their pictures, for example to use them in Obsidian. You can bring back what you change there."
    >
      <p className="text-xs text-ink-secondary">
        These are plain files. Everyone who can open the folder can read them.
      </p>
      {config.data && <MarkdownFolder savedDir={config.data.dir ?? SUGGESTED_FOLDER} />}
    </SettingsCard>
  );
}

function MarkdownFolder(props: { savedDir: string }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const safeUndo = useSafeUndo();
  const [dir, setDir] = useState(props.savedDir);
  const [addNewFiles, setAddNewFiles] = useState(false);
  const [preview, setPreview] = useState("");
  /** Files changed in the folder since they were written, which writing leaves alone. */
  const [changedFiles, setChangedFiles] = useState<string[]>([]);
  /** Files changed both in the folder and here. */
  const [conflicts, setConflicts] = useState<VaultMirrorConflict[]>([]);
  /** Files written by another B4Work for pages and items that this B4Work doesn't have. */
  const [unknownPageFiles, setUnknownPageFiles] = useState<string[]>([]);
  const [unknownItemFiles, setUnknownItemFiles] = useState<string[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);

  function clearResults() {
    setPreview("");
    setChangedFiles([]);
    setConflicts([]);
    setUnknownPageFiles([]);
    setUnknownItemFiles([]);
    setWarnings([]);
  }

  const write = useMutation({
    mutationFn: (options: WriteOptions) => api.exportVaultMirror(dir, options),
    onError: () => setPreview(""),
    onSuccess: ({ result }, { dryRun, onlyFiles }) => {
      if (dryRun) {
        setPreview(describeWrite(result));
        return;
      }
      setPreview("");
      if (onlyFiles) {
        setChangedFiles((files) => files.filter((file) => !onlyFiles.includes(file)));
        setConflicts((all) => all.filter(({ file }) => !onlyFiles.includes(file)));
      } else {
        setChangedFiles(result.preservedDirtyFiles);
        setConflicts([]);
        setUnknownPageFiles(result.unknownPageFiles ?? []);
        setUnknownItemFiles(result.unknownItemFiles ?? []);
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.mirrorConfig() });
      const hasNotice =
        result.preservedDirtyFiles.length > 0 ||
        (result.unknownPageFiles?.length ?? 0) > 0 ||
        (result.unknownItemFiles?.length ?? 0) > 0;
      toast.push({
        tone: hasNotice ? "info" : "success",
        message: describeWrite(result),
      });
    },
  });

  const read = useMutation({
    mutationFn: (options: ReadOptions) =>
      api.importVaultMirror(dir, {
        ...options,
        importNewPages: options.importNewPages ?? (addNewFiles && !options.onlyFiles),
      }),
    onError: () => setPreview(""),
    onSuccess: ({ result }, { dryRun, onlyFiles, importNewPages }) => {
      setWarnings(result.warnings ?? []);
      if (dryRun) {
        setPreview(describeRead(result));
        return;
      }
      setPreview("");
      // A file that is still different is now a conflict
      const isDone = (file: string) => !onlyFiles || onlyFiles.includes(file);
      setChangedFiles((files) => files.filter((file) => !isDone(file)));
      setConflicts((all) => [...all.filter(({ file }) => !isDone(file)), ...result.conflicts]);
      if (onlyFiles) {
        if (importNewPages) {
          setUnknownPageFiles((files) => files.filter((file) => !onlyFiles.includes(file)));
        }
      } else {
        setUnknownPageFiles(result.unknownPageFiles ?? []);
        setUnknownItemFiles(result.unknownItemFiles ?? []);
      }
      void queryClient.invalidateQueries();
      const { batchId } = result;
      const hasNotice =
        result.conflicts.length > 0 ||
        (result.unknownPageFiles?.length ?? 0) > 0 ||
        (result.unknownItemFiles?.length ?? 0) > 0;
      toast.push({
        tone: hasNotice ? "info" : "success",
        message: describeRead(result),
        actionLabel: batchId ? "Undo" : undefined,
        onAction: batchId ? () => safeUndo.undoBatch(batchId) : undefined,
      });
    },
  });

  const busy = write.isPending || read.isPending;
  const unusable = busy || !dir.trim();

  return (
    <>
      <input
        type="text"
        aria-label="Markdown folder"
        value={dir}
        onChange={(e) => {
          setDir(e.target.value);
          clearResults();
        }}
        placeholder={SUGGESTED_FOLDER}
        className="w-full rounded-md border border-border-subtle bg-surface-base px-3 py-1.5 font-mono text-xs text-ink-primary focus-visible:outline-hidden focus-visible:border-accent"
      />
      <div className="divide-y divide-border-subtle rounded-md border border-border-subtle text-xs">
        <Direction
          title="To the folder"
          description="Writes your pages and items, and leaves files alone that you changed there."
        >
          <button
            type="button"
            disabled={unusable}
            onClick={() => write.mutate({ dryRun: true })}
            aria-label="Preview writing files"
            className={SECONDARY_BUTTON}
          >
            Preview
          </button>
          <button
            type="button"
            disabled={unusable}
            onClick={() => write.mutate({})}
            className={SECONDARY_BUTTON}
          >
            Write files
          </button>
        </Direction>
        <Direction
          title="From the folder"
          description={
            <>
              Brings in what you changed there.
              <label className="mt-1.5 flex cursor-pointer items-center gap-2 text-ink-primary">
                <input
                  type="checkbox"
                  checked={addNewFiles}
                  onChange={(e) => {
                    setAddNewFiles(e.target.checked);
                    setPreview("");
                  }}
                  className="h-3.5 w-3.5 accent-accent"
                />
                Also add new files as pages
              </label>
            </>
          }
        >
          <button
            type="button"
            disabled={unusable}
            onClick={() => read.mutate({ dryRun: true })}
            aria-label="Preview bringing in changes"
            className={SECONDARY_BUTTON}
          >
            Preview
          </button>
          <button
            type="button"
            disabled={unusable}
            onClick={() => read.mutate({})}
            className={SECONDARY_BUTTON}
          >
            Bring in changes
          </button>
        </Direction>
      </div>

      {preview && (
        <output className="block rounded-md bg-surface-card px-3 py-2 text-xs leading-relaxed text-ink-primary">
          Nothing has changed yet. {preview}
        </output>
      )}
      {warnings.slice(0, 5).map((warning) => (
        <p key={warning} className="text-xs text-warning">
          {warning}
        </p>
      ))}
      {(unknownPageFiles.length > 0 || unknownItemFiles.length > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border-subtle bg-surface-card px-3.5 py-2.5 text-xs">
          <div className="min-w-0 flex-1 basis-56 space-y-0.5">
            <p className="text-ink-primary">
              {describeUnknownFilesSentence(unknownPageFiles.length, unknownItemFiles.length)}
            </p>
            {unknownPageFiles.length > 0 && unknownItemFiles.length > 0 && (
              <p className="text-ink-secondary">
                {unknownItemFiles.length === 1
                  ? "1 item stays in the folder."
                  : `${unknownItemFiles.length} items stay in the folder.`}
              </p>
            )}
            {unknownPageFiles.length === 0 && unknownItemFiles.length > 0 && (
              <p className="text-ink-secondary">
                {unknownItemFiles.length === 1
                  ? "It stays in the folder."
                  : "They stay in the folder."}
              </p>
            )}
          </div>
          {unknownPageFiles.length > 0 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => read.mutate({ importNewPages: true, onlyFiles: unknownPageFiles })}
              className={SECONDARY_BUTTON}
            >
              Add the pages
            </button>
          )}
        </div>
      )}
      <FileList
        title="These files are different in the folder, so they were left alone:"
        files={changedFiles.map((file) => ({ file }))}
        busy={busy}
        useFile="Bring in"
        onUseFile={(file) => read.mutate({ onlyFiles: [file] })}
        onUseOurs={(file) => write.mutate({ overwriteDirty: true, onlyFiles: [file] })}
        onOverwriteAll={
          changedFiles.length > 1
            ? () => write.mutate({ overwriteDirty: true, onlyFiles: changedFiles })
            : undefined
        }
      />
      <FileList
        title="These files were skipped:"
        files={conflicts}
        busy={busy}
        useFile="Use the file"
        onUseFile={(file) => read.mutate({ force: true, onlyFiles: [file] })}
        onUseOurs={(file) => write.mutate({ overwriteDirty: true, onlyFiles: [file] })}
        onOverwriteAll={
          conflicts.length > 1
            ? () =>
                write.mutate({
                  overwriteDirty: true,
                  onlyFiles: conflicts.map((c) => c.file),
                })
            : undefined
        }
      />
    </>
  );
}

function Direction(props: { title: string; description: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3">
      <div className="min-w-0 flex-1 basis-56">
        <h3 className="text-sm font-medium text-ink-primary">{props.title}</h3>
        <div className="mt-0.5 text-ink-secondary">{props.description}</div>
      </div>
      <div className="flex gap-2">{props.children}</div>
    </div>
  );
}

/** Files of which the version in the folder and the one in B4Work are different. */
function FileList(props: {
  title: string;
  files: Array<{ file: string; reason?: string }>;
  busy: boolean;
  useFile: string;
  onUseFile: (file: string) => void;
  onUseOurs: (file: string) => void;
  onOverwriteAll?: () => void;
}) {
  if (props.files.length === 0) return null;
  return (
    <div className="space-y-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-ink-primary">{props.title}</p>
        {props.onOverwriteAll && (
          <button
            type="button"
            disabled={props.busy}
            onClick={props.onOverwriteAll}
            className={SECONDARY_BUTTON}
          >
            Overwrite all
          </button>
        )}
      </div>
      <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle">
        {props.files.map(({ file, reason }) => (
          <li
            key={file}
            className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
          >
            <div className="min-w-0 flex-1 basis-56">
              <div className="break-all font-mono text-ink-primary">{file}</div>
              {reason && <div className="mt-0.5 text-ink-secondary">{reason}</div>}
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={props.busy}
                aria-label={`${props.useFile}: ${file}`}
                onClick={() => props.onUseFile(file)}
                className={SECONDARY_BUTTON}
              >
                {props.useFile}
              </button>
              <button
                type="button"
                disabled={props.busy}
                aria-label={`Overwrite with B4Work's version: ${file}`}
                onClick={() => props.onUseOurs(file)}
                className={SECONDARY_BUTTON}
              >
                Overwrite
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function describeUnknownFilesSentence(unknownPages: number, unknownItems: number): string {
  const total = unknownPages + unknownItems;
  if (total === 0) return "";
  if (unknownPages > 0 && unknownItems > 0) {
    return `${countOf(total, "file")} belong to pages and items that this B4Work doesn't have (${countOf(unknownPages, "page")} and ${countOf(unknownItems, "item")}).`;
  }
  if (unknownPages > 0) {
    return unknownPages === 1
      ? "1 file belongs to a page that this B4Work doesn't have."
      : `${unknownPages} files belong to pages that this B4Work doesn't have.`;
  }
  return unknownItems === 1
    ? "1 file belongs to an item that this B4Work doesn't have."
    : `${unknownItems} files belong to items that this B4Work doesn't have.`;
}

function describeWrite(result: VaultMirrorExportResult): string {
  const [write, remove, leave] = result.dryRun
    ? ["Would write", "Would remove", "Would leave"]
    : ["Wrote", "Removed", "Left"];
  const removed = result.removedStaleFiles.length;
  const left = result.preservedDirtyFiles.length;
  const unknown = describeUnknownFilesSentence(
    result.unknownPageFiles?.length ?? 0,
    result.unknownItemFiles?.length ?? 0,
  );
  const written = describeCounts([
    [result.pagesWritten, "page"],
    [result.itemsWritten, "item"],
    [result.filesCopied, "new file"],
  ]);
  return [
    `${write} ${written || "nothing"}.`,
    removed > 0 && `${remove} ${countOf(removed, "file")} of what you deleted or archived.`,
    left > 0 && `${leave} ${countOf(left, "file")} alone that changed in the folder.`,
    unknown,
  ]
    .filter(Boolean)
    .join(" ");
}

function describeRead(result: VaultMirrorImportResult): string {
  const [update, add, skip] = result.dryRun
    ? ["Would update", "Would add", "Would skip"]
    : ["Updated", "Added", "Skipped"];
  const updated = describeCounts([
    [result.pagesUpdated, "page"],
    [result.itemsUpdated, "item"],
  ]);
  const added = describeCounts([
    [result.pagesCreated ?? 0, "new page"],
    [result.filesAdded, "file"],
  ]);
  const skipped = result.conflicts.length;
  const unknown = describeUnknownFilesSentence(
    result.unknownPageFiles?.length ?? 0,
    result.unknownItemFiles?.length ?? 0,
  );
  return (
    [
      updated && `${update} ${updated}.`,
      added && `${add} ${added}.`,
      skipped > 0 && `${skip} ${countOf(skipped, "file")}.`,
      unknown,
    ]
      .filter(Boolean)
      .join(" ") || "There is nothing new in the folder."
  );
}
