import type {
  ArchiveDoneAge,
  BootstrapSpaceProject,
  SpaceWithMeta,
  Status,
} from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../lib/api.ts";
import { formatLongMonthDay, useTodayDateKey } from "../../lib/date.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useUndoableChange } from "../../lib/useUndoableChange.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { FormDialog } from "../../ui/FormDialog.tsx";
import { LoadError } from "../../ui/LoadError.tsx";

const AGE_OPTIONS: ReadonlyArray<{ value: ArchiveDoneAge; label: string }> = [
  { value: "week", label: "Older than a week" },
  { value: "month", label: "Older than a month" },
  { value: "three_months", label: "Older than three months" },
  { value: "all", label: "All" },
];

/** Archives finished items in a done status older than a chosen cutoff, in one undoable step. */
export function ArchiveDoneDialog(props: {
  entry: SpaceWithMeta;
  status: Status;
  project?: Pick<BootstrapSpaceProject, "id" | "name">;
  onClose: () => void;
}) {
  const { entry, status, project, onClose } = props;
  const { space } = entry;
  const todayKey = useTodayDateKey();
  const [olderThan, setOlderThan] = useState<ArchiveDoneAge>("month");
  const change = useUndoableChange({ showsOwnError: true });

  const { data, error, refetch } = useQuery({
    queryKey: queryKeys.archiveDonePreview(space.id, status.id, todayKey, project?.id),
    queryFn: () => api.previewArchiveDoneItems(space.id, status.id, todayKey, project?.id),
  });

  const selectedCount = data ? data.counts[olderThan] : 0;
  const submitLabel = selectedCount > 0 ? `Archive ${countOf(selectedCount, "item")}` : "Archive";

  return (
    <FormDialog
      title="Archive what is done"
      submitLabel={submitLabel}
      isComplete={data !== undefined && selectedCount > 0}
      change={change}
      onClose={onClose}
      onSubmit={() =>
        change.mutate({
          run: async (options) => {
            const res = await api.archiveDoneItems(
              space.id,
              {
                statusId: status.id,
                ...(project ? { projectId: project.id } : {}),
                olderThan,
                dateKey: todayKey,
              },
              options,
            );
            onClose();
            const subtasks = res.affectedSubtasks
              ? ` and ${countOf(res.affectedSubtasks, "subtask")}`
              : "";
            return `Archived ${countOf(res.archivedCount, "item")}${subtasks}`;
          },
        })
      }
    >
      <p>
        Choose what to put away from “<Bidi className="b4-bidi">{status.name}</Bidi>”
        {project ? (
          <>
            {" "}
            in “<Bidi className="b4-bidi">{project.name}</Bidi>”
          </>
        ) : null}
        . Archived items stay in search, cycles, and Metrics, and you can restore them from Views →
        Archived.
      </p>

      {error ? (
        <LoadError message="Could not count finished items." onRetry={() => void refetch()} />
      ) : !data ? (
        <p className="text-xs text-ink-muted">Counting finished items…</p>
      ) : data.counts.all === 0 ? (
        <p className="rounded-lg border border-border-subtle bg-surface-card px-3 py-2.5 text-xs text-ink-secondary">
          There are no finished items in “<Bidi className="b4-bidi">{status.name}</Bidi>” right now.
        </p>
      ) : (
        <fieldset className="space-y-1.5">
          <legend className="sr-only">How old finished items should be</legend>
          {AGE_OPTIONS.map((option) => {
            const count = data.counts[option.value];
            const detail =
              option.value === "all"
                ? `Everything in ${status.name}`
                : `Done before ${formatLongMonthDay(data.cutoffs[option.value], todayKey)}`;
            const checked = olderThan === option.value;
            return (
              <label
                key={option.value}
                className={`flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2 text-xs transition-colors ${
                  checked
                    ? "border-accent bg-accent/10 text-ink-primary forced-colors:border-[Highlight]"
                    : "border-border-subtle bg-surface-card text-ink-secondary hover:border-border-strong hover:text-ink-primary"
                }`}
              >
                <span className="flex min-w-0 items-start gap-2.5">
                  <input
                    type="radio"
                    name="archive-done-age"
                    value={option.value}
                    checked={checked}
                    onChange={() => setOlderThan(option.value)}
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-accent"
                  />
                  <span className="min-w-0">
                    <span className="block font-medium text-ink-primary">{option.label}</span>
                    <span className="b4-bidi block text-2xs text-ink-muted">{detail}</span>
                  </span>
                </span>
                <span className="shrink-0 font-medium text-ink-primary tabular-nums">
                  {countOf(count, "item")}
                </span>
              </label>
            );
          })}
        </fieldset>
      )}

      {data?.hasMarkdownFolder && (
        <p className="rounded-lg border border-border-subtle bg-surface-card px-3 py-2 text-xs text-ink-secondary">
          Archived items leave your Markdown folder with the next{" "}
          <span className="font-medium text-ink-primary">Write files</span>.
        </p>
      )}
    </FormDialog>
  );
}
