import type {
  DetectedImportFormat,
  ImportFormat,
  SpaceWithMeta,
  WorkspaceImportCommitResult,
  WorkspaceImportInput,
  WorkspaceImportPreview,
} from "@b4work/contracts";
import {
  describeImportDueTimeNote,
  describeImportInFileLines,
  describeImportSkipped,
  describeImportSpaceRouting,
  describeImportUndatedCompletedNote,
} from "@b4work/contracts/importPreview";
import { countOf, describeCounts } from "@b4work/contracts/words";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { TriangleAlert, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { useToast } from "../lib/toast.tsx";
import { useSafeUndo } from "../lib/useItemMutations.ts";
import { PRIMARY_BUTTON } from "../ui/buttonStyles.ts";
import { PriorityBadge } from "../ui/PriorityBadge.tsx";
import { FileOrText } from "./FileOrText.tsx";
import { SettingsCard } from "./SettingsCard.tsx";
import { LabeledSelect, SpaceSelect } from "./selects.tsx";

const FORMAT_LABELS: Record<DetectedImportFormat, string> = {
  linear_csv: "Linear (CSV)",
  todoist_csv: "Todoist (CSV)",
  plane_csv: "Plane (CSV)",
  trello_json: "Trello (JSON)",
  b4work_json: "B4Work (JSON)",
  generic_csv: "Another CSV file",
};

/** Put things where the file says they belong. */
const AS_IN_FILE = "as-in-file";
/** Put everything into a brand-new Space named after the file or team. */
const NEW_SPACE = "__new_space__";
const MAX_THIRD_PARTY_MB = 2;
const MAX_B4WORK_JSON_MB = 100;

function spaceNameFromFile(fileName: string): string {
  return fileName
    .trim()
    .replace(/\.(?:csv|json)$/i, "")
    .trim()
    .slice(0, 80);
}

function isJsonFile(file: File): boolean {
  return file.name.toLowerCase().endsWith(".json") || file.type === "application/json";
}

function looksLikeB4WorkJson(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("{")) return false;
  return /"(?:schemaVersion|b4workVersion)"\s*:/.test(text) && /"items"\s*:\s*\[/.test(text);
}

export function ImportTasksCard(props: { spaces: SpaceWithMeta[] }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const safeUndo = useSafeUndo();
  const newSpaceInputId = useId();
  const [content, setContent] = useState("");
  const [fileName, setFileName] = useState("");
  const [format, setFormat] = useState<ImportFormat>("auto");
  const [destination, setDestination] = useState(AS_IN_FILE);
  const [newSpaceName, setNewSpaceName] = useState("");
  const [lastImported, setLastImported] = useState<{
    summary: string;
    warnings: string[];
  } | null>(null);
  const userPickedDestRef = useRef(false);
  const autoSelectedTeamRef = useRef<string | null>(null);

  const {
    mutate: check,
    reset: clearCheck,
    data,
    error,
  } = useMutation({
    mutationFn: (input: WorkspaceImportInput) => api.previewImport(input),
    meta: { showsOwnError: true },
  });
  const preview = data?.preview;

  const requestNewSpaceName =
    destination === NEW_SPACE
      ? newSpaceName.trim() || spaceNameFromFile(fileName) || "Imported tasks"
      : "";
  const displayNewSpaceName =
    destination === NEW_SPACE
      ? requestNewSpaceName
      : newSpaceName.trim() ||
        preview?.suggestedSpaceName ||
        spaceNameFromFile(fileName) ||
        "Imported tasks";

  // For Linear CSV with a Team column, start with a new Space named after the team (unless user already chose).
  useEffect(() => {
    if (!preview || !content.trim()) return;
    if (userPickedDestRef.current || destination !== AS_IN_FILE) return;
    if (preview.detectedFormat !== "linear_csv" || !preview.suggestedSpaceName) return;
    const key = `${content.length}:${preview.suggestedSpaceName}`;
    if (autoSelectedTeamRef.current === key) return;
    autoSelectedTeamRef.current = key;
    setNewSpaceName(preview.suggestedSpaceName);
    setDestination(NEW_SPACE);
  }, [preview, content, destination]);

  // Looks at the text shortly after it, or how to read it, changes. That adds nothing yet.
  useEffect(() => {
    clearCheck();
    if (!content.trim()) return;
    const timer = setTimeout(
      () => check(importInput(content, format, destination, requestNewSpaceName)),
      200,
    );
    return () => clearTimeout(timer);
  }, [content, format, destination, requestNewSpaceName, check, clearCheck]);

  const commit = useMutation({
    mutationFn: () =>
      api.commitImport(importInput(content, format, destination, requestNewSpaceName)),
    onSuccess: ({ result }) => {
      const summary = describeCreated(result) || "nothing new";
      const resultWarnings = result.warnings ?? [];
      setContent("");
      setFileName("");
      setDestination(AS_IN_FILE);
      setNewSpaceName("");
      userPickedDestRef.current = false;
      autoSelectedTeamRef.current = null;
      setLastImported(resultWarnings.length > 0 ? { summary, warnings: resultWarnings } : null);
      void queryClient.invalidateQueries();
      toast.push({
        tone: "success",
        message: `Imported ${summary}`,
        actionLabel: "Undo",
        onAction: () => safeUndo.undoBatch(result.batchId),
      });
    },
  });

  const handleContentChange = (next: string) => {
    setContent(next);
    if (next.trim()) {
      setLastImported(null);
    }
    if (!next.trim()) {
      setDestination(AS_IN_FILE);
      setNewSpaceName("");
      userPickedDestRef.current = false;
      autoSelectedTeamRef.current = null;
    }
  };

  const handleFileNameChange = (nextFileName: string) => {
    setFileName(nextFileName);
    userPickedDestRef.current = false;
    autoSelectedTeamRef.current = null;
    setDestination(AS_IN_FILE);
    setNewSpaceName(spaceNameFromFile(nextFileName));
  };

  return (
    <SettingsCard
      title="Import tasks"
      description="From Linear, Todoist, Trello, Plane or any CSV file, or from a JSON export of B4Work. You see what would be added first."
    >
      <FileOrText
        accept=".csv,.json,text/csv,application/json"
        maxMegabytes={MAX_THIRD_PARTY_MB}
        maxMegabytesForFile={(file) => (isJsonFile(file) ? MAX_B4WORK_JSON_MB : MAX_THIRD_PARTY_MB)}
        validateFileText={(text, file) => {
          if (file.size <= MAX_THIRD_PARTY_MB * 1024 * 1024) return null;
          if (format === "b4work_json" || looksLikeB4WorkJson(text)) return null;
          return `${file.name} is larger than ${MAX_THIRD_PARTY_MB} MB. Only B4Work JSON exports can be up to ${MAX_B4WORK_JSON_MB} MB.`;
        }}
        placeholder={"Title,Priority,Due Date\nPaint the fence,high,2027-04-30"}
        text={content}
        onChange={handleContentChange}
        onFileNameChange={handleFileNameChange}
      />
      {!content.trim() && lastImported && lastImported.warnings.length > 0 && (
        <section
          aria-label="Last import warnings"
          className="space-y-2 rounded-md border border-border-subtle bg-surface-base p-3 text-xs"
        >
          <div className="flex items-start justify-between gap-2">
            <p className="font-medium text-ink-primary">Imported {lastImported.summary}</p>
            <button
              type="button"
              aria-label="Dismiss import warnings"
              onClick={() => setLastImported(null)}
              className="rounded p-0.5 text-ink-secondary hover:text-ink-primary"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <ImportWarnings warnings={lastImported.warnings} />
        </section>
      )}
      {content.trim() && (
        <>
          <div className="flex flex-wrap gap-3">
            <LabeledSelect
              label="Format"
              value={format}
              onChange={(value) => setFormat(value as ImportFormat)}
            >
              <option value="auto">
                {preview ? `Found: ${FORMAT_LABELS[preview.detectedFormat]}` : "Find out"}
              </option>
              {Object.entries(FORMAT_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </LabeledSelect>
            <SpaceSelect
              label="Add to"
              spaces={props.spaces}
              value={destination}
              onChange={(value) => {
                userPickedDestRef.current = true;
                setDestination(value);
                if (value === NEW_SPACE && !newSpaceName.trim()) {
                  setNewSpaceName(
                    preview?.suggestedSpaceName || spaceNameFromFile(fileName) || "Imported tasks",
                  );
                }
              }}
            >
              <option value={AS_IN_FILE}>The Spaces in the file, or Intake</option>
              <option value={NEW_SPACE}>{`New Space: ${displayNewSpaceName}`}</option>
            </SpaceSelect>
            {destination === NEW_SPACE && (
              <div className="min-w-0 flex-1 basis-48 space-y-1">
                <label htmlFor={newSpaceInputId} className="block text-xs text-ink-secondary">
                  New Space name
                </label>
                <input
                  id={newSpaceInputId}
                  type="text"
                  dir="auto"
                  maxLength={80}
                  value={newSpaceName}
                  onChange={(e) => setNewSpaceName(e.target.value)}
                  placeholder={spaceNameFromFile(fileName) || "Imported tasks"}
                  className="w-full rounded-md border border-border-subtle bg-surface-base px-2.5 py-1.5 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent"
                />
              </div>
            )}
          </div>
          {error && (
            <p role="alert" className="text-xs text-danger">
              {error.message}
            </p>
          )}
          {preview && <ImportPreview preview={preview} />}
          <button
            type="button"
            disabled={!preview || commit.isPending}
            onClick={() => commit.mutate()}
            className={PRIMARY_BUTTON}
          >
            {commit.isPending ? "Importing…" : "Import"}
          </button>
        </>
      )}
    </SettingsCard>
  );
}

function ImportWarnings(props: { warnings: readonly string[] }) {
  if (props.warnings.length === 0) return null;
  return (
    <div className="space-y-1.5">
      <p className="font-medium text-warning">{countOf(props.warnings.length, "warning")}</p>
      <div className="max-h-60 space-y-1 overflow-y-auto pr-1">
        {props.warnings.map((warning, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: preview warnings have no ids and never reorder
          <p key={`${index}:${warning}`} className="flex items-start gap-1.5 text-warning">
            <TriangleAlert className="mt-px h-3.5 w-3.5 shrink-0" />
            <span>{warning}</span>
          </p>
        ))}
      </div>
    </div>
  );
}

function ImportPreview(props: { preview: WorkspaceImportPreview }) {
  const { counts, fieldNames, sampleItems, warnings } = props.preview;
  const summary = describeCounts([
    [counts.items, "item"],
    [counts.subtasks, "subtask"],
    [counts.spacesToCreate, "new Space"],
    [counts.labelsToCreate, "new label"],
    [counts.cycles, "cycle"],
    [counts.fieldDefinitions, "custom field"],
    [counts.pages, "page"],
    [counts.pageTemplates, "page template"],
    [counts.habits, "habit"],
    [counts.habitEntries, "habit day"],
    [counts.focusSessions, "focus session"],
    [counts.comments, "comment"],
  ]);
  const skippedText = describeImportSkipped(counts.skipped, props.preview.skippedSummary);
  const inFileLines = describeImportInFileLines(props.preview);
  const dueTimeNote = describeImportDueTimeNote(props.preview.dueTimesNormalized);
  const undatedDoneNote = describeImportUndatedCompletedNote(props.preview.undatedCompletedCount);
  const routing = describeImportSpaceRouting(props.preview.spaceDestinations);

  return (
    <section
      aria-label="What would be added"
      className="space-y-2.5 rounded-md border border-border-subtle bg-surface-base p-3 text-xs"
    >
      <div className="space-y-1">
        <p className="font-medium text-ink-primary">
          {summary ? `Would add ${summary}` : "Nothing to add"}
          {skippedText && `, and skip ${skippedText}`}
        </p>
        {inFileLines.length > 0 && (
          <ul className="space-y-0.5 text-ink-secondary">
            {inFileLines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
        {dueTimeNote && <p className="text-ink-secondary">{dueTimeNote}</p>}
        {undatedDoneNote && <p className="text-ink-secondary">{undatedDoneNote}</p>}
        {fieldNames && fieldNames.length > 0 && (
          <p className="text-ink-secondary">
            Custom fields to add: {fieldNames.slice(0, 8).join(", ")}
            {fieldNames.length > 8 ? ` (+${fieldNames.length - 8} more)` : ""}
          </p>
        )}
      </div>
      {(routing.existingLines.length > 0 || routing.newSummary) && (
        <section
          aria-label="Where Spaces go"
          className="space-y-1 border-t border-border-subtle pt-2"
        >
          {routing.existingLines.length > 0 && (
            <ul className="space-y-0.5 text-ink-primary">
              {routing.existingLines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
          {routing.newSummary && (
            <details className="text-ink-secondary">
              <summary className="cursor-pointer select-none text-ink-primary hover:text-accent">
                {routing.newSummary}
              </summary>
              <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto pl-4 text-ink-secondary">
                {routing.newSpaces.map((sp, index) => {
                  const detail = describeCounts([
                    [sp.itemCount, "item"],
                    [sp.pageCount, "page"],
                    [sp.habitCount, "habit"],
                  ]);
                  return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: preview spaces have no ids and never reorder
                    <li key={`${index}:${sp.name}`}>
                      {sp.name}
                      {detail ? ` (${detail})` : ""}
                    </li>
                  );
                })}
              </ul>
            </details>
          )}
        </section>
      )}
      <ImportWarnings warnings={warnings} />
      {sampleItems.length > 0 && (
        <ul className="divide-y divide-border-subtle">
          {sampleItems.slice(0, 6).map((item, index) => (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: the rows have no ids, and never move
              key={index}
              className="flex items-center justify-between gap-3 py-1.5"
            >
              <span className={`truncate text-ink-primary ${item.isSubtask ? "pl-4" : ""}`}>
                {item.title}
              </span>
              <span className="flex shrink-0 items-center gap-2 text-ink-secondary">
                {item.labels.slice(0, 2).join(", ")}
                {item.statusHint && <span>{item.statusHint}</span>}
                <PriorityBadge priority={item.priority} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function importInput(
  content: string,
  format: ImportFormat,
  destination: string,
  newSpaceName: string,
): WorkspaceImportInput {
  if (destination === NEW_SPACE) {
    const trimmed = newSpaceName.trim();
    return {
      format,
      content,
      ...(trimmed ? { createSpaceName: trimmed } : {}),
    };
  }
  return {
    format,
    content,
    ...(destination !== AS_IN_FILE && { targetSpaceId: destination || null }),
  };
}

function describeCreated({ created }: WorkspaceImportCommitResult): string {
  return describeCounts([
    [created.items + created.subtasks, "item"],
    [created.spaces, "Space"],
    [created.labels, "label"],
    [created.cycles, "cycle"],
    [created.fieldDefinitions, "custom field"],
    [created.pages, "page"],
    [created.pageTemplates, "page template"],
    [created.habits, "habit"],
    [created.habitEntries, "habit day"],
    [created.focusSessions, "focus session"],
    [created.comments, "comment"],
  ]);
}
