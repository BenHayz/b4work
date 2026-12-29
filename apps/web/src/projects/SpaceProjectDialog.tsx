import type { Project, ProjectStatus } from "@b4work/contracts";
import { PROJECT_STATUS_LABELS, PROJECT_STATUSES } from "@b4work/contracts/projects";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../lib/api.ts";
import { createClientBatchId } from "../lib/batchId.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useOfferUndo } from "../lib/useUndoableChange.ts";
import { PRIMARY_BUTTON, QUIET_BUTTON } from "../ui/buttonStyles.ts";
import { ColorChoice } from "../ui/ColorChoice.tsx";
import { DateField } from "../ui/DateField.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";

export interface SpaceProjectDialogProps {
  spaceId: string;
  spaceName: string;
  defaultColor?: string;
  /** Pass an existing project to edit it; omit to create a new project. */
  project?: Pick<
    Project,
    "id" | "name" | "description" | "color" | "status" | "targetDate" | "version"
  >;
  onSaved?: (project: Project) => void;
  onClose: () => void;
}

/** Creates or edits a Project inside a Space. */
export function SpaceProjectDialog(props: SpaceProjectDialogProps) {
  const { spaceId, spaceName, project } = props;
  const isEditing = Boolean(project);
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  const formId = useId();
  const nameId = useId();
  const descId = useId();
  const statusId = useId();
  const targetDateId = useId();

  const [name, setName] = useState(project?.name ?? "");
  const [description, setDescription] = useState(project?.description ?? "");
  const [status, setStatus] = useState<ProjectStatus>(project?.status ?? "active");
  const [color, setColor] = useState(project?.color ?? props.defaultColor ?? "#6366f1");
  const [targetDate, setTargetDate] = useState<string | null>(project?.targetDate ?? null);

  const save = useMutation({
    mutationFn: async () => {
      const batchId = createClientBatchId();
      const trimmedName = name.trim();
      const trimmedDesc = description.trim();
      if (project) {
        const res = await api.updateProject(
          project.id,
          {
            name: trimmedName,
            description: trimmedDesc,
            status,
            color,
            targetDate,
            expectedVersion: project.version,
          },
          { batchId },
        );
        return { project: res.project, batchId };
      }
      const res = await api.createProject(
        spaceId,
        {
          name: trimmedName,
          description: trimmedDesc,
          status,
          color,
          ...(targetDate ? { targetDate } : {}),
        },
        { batchId },
      );
      return { project: res.project, batchId };
    },
    meta: { showsOwnError: true },
    onSuccess: async ({ project: saved, batchId }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix }),
        queryClient.invalidateQueries({ queryKey: queryKeys.spaceProjectsPrefix }),
        queryClient.invalidateQueries({ queryKey: queryKeys.spaceOverviewPrefix }),
        queryClient.invalidateQueries({ queryKey: queryKeys.projectsPrefix }),
        queryClient.invalidateQueries({ queryKey: queryKeys.todayPrefix }),
      ]);
      offerUndo(
        isEditing ? `Updated project “${saved.name}”` : `Created project “${saved.name}”`,
        batchId,
      );
      props.onSaved?.(saved);
      props.onClose();
    },
  });

  return (
    <Dialog
      title={isEditing ? "Edit project" : `New project in ${spaceName}`}
      busy={save.isPending}
      onClose={props.onClose}
      actions={
        <button
          type="submit"
          form={formId}
          disabled={save.isPending || !name.trim()}
          className={PRIMARY_BUTTON}
        >
          {isEditing ? "Save" : "Create project"}
        </button>
      }
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          const trimmedName = name.trim();
          const trimmedDesc = description.trim();
          if (!trimmedName || save.isPending) return;
          if (
            project &&
            trimmedName === project.name &&
            trimmedDesc === project.description &&
            status === project.status &&
            color === project.color &&
            targetDate === project.targetDate
          ) {
            props.onClose();
            return;
          }
          save.mutate();
        }}
        className="space-y-4 text-xs text-ink-secondary"
      >
        <div className="space-y-1">
          <label htmlFor={nameId} className="block">
            Name
          </label>
          <input
            id={nameId}
            required
            dir="auto"
            maxLength={100}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="e.g. Website launch"
            className={FIELD}
          />
        </div>

        <div className="space-y-1">
          <label htmlFor={descId} className="block">
            Description (optional)
          </label>
          <textarea
            id={descId}
            dir="auto"
            rows={3}
            maxLength={2000}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="What is the goal or scope?"
            className={FIELD}
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor={statusId} className="block">
              Status
            </label>
            <select
              id={statusId}
              value={status}
              onChange={(event) => setStatus(event.target.value as ProjectStatus)}
              className={FIELD}
            >
              {PROJECT_STATUSES.map((value) => (
                <option key={value} value={value}>
                  {PROJECT_STATUS_LABELS[value]}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor={targetDateId} className="block">
              Target date (optional)
            </label>
            <div className="flex items-center gap-1.5">
              <div className="min-w-0 flex-1">
                <DateField
                  id={targetDateId}
                  value={targetDate ?? ""}
                  onCommit={(dateKey) => setTargetDate(dateKey)}
                  className={FIELD}
                />
              </div>
              {targetDate && (
                <button type="button" onClick={() => setTargetDate(null)} className={QUIET_BUTTON}>
                  Clear
                </button>
              )}
            </div>
          </div>
        </div>

        <ColorChoice value={color} onChange={setColor} />
      </form>
      {save.error && (
        <p role="alert" className="text-xs text-danger">
          {save.error.message}
        </p>
      )}
    </Dialog>
  );
}
