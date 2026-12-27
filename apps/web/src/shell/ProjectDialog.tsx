import type { Item, Space, T3Project, WorkOnItemInput } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { FormDialog } from "../ui/FormDialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";
import { LoadError } from "../ui/LoadError.tsx";

/** Asks in which project of T3 Code an agent should work on an item. */
export function ProjectDialog(props: {
  item: Item;
  /** Where the item is, if it is in a Space. */
  space: Pick<Space, "name"> | null;
  /** Saves what someone has just written, such as a title that names the project. */
  saveText?: () => Promise<void>;
  onStart: (where: WorkOnItemInput) => void;
  onClose: () => void;
}) {
  const { item, space } = props;
  const projectId = useId();
  const folderId = useId();
  const { data, error, refetch } = useQuery({
    queryKey: queryKeys.t3Projects(item.id),
    queryFn: async () => {
      await props.saveText?.();
      return api.getT3Projects(item.id);
    },
    gcTime: 0, // Both the item and the projects can be different the next time
  });
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [isTicked, setIsTicked] = useState<boolean | null>(null);
  const project = data?.projects.find(({ id }) => id === (chosenId ?? data.suggestedId));
  const isForSpace = isTicked ?? (project !== undefined && project.id === data?.spaceProjectId);

  return (
    <FormDialog
      title="Where should the agent work?"
      about={item.title}
      submitLabel="Start"
      isComplete={project !== undefined}
      change={{ isPending: false, error: null }}
      onSubmit={() => {
        if (!project) return;
        // Not ticked can also mean that it's only about this item
        const isAboutSpace = space !== null && (isForSpace || isTicked !== null);
        props.onStart({ projectId: project.id, ...(isAboutSpace && { isForSpace }) });
      }}
      onClose={props.onClose}
    >
      {data?.hasAgent && (
        <p>
          An agent has this already, and won't hear of the new one. If it still works on it, stop it
          first.
        </p>
      )}
      {error && !data ? (
        <LoadError message={error.message} onRetry={() => void refetch()} />
      ) : (
        <>
          <div className="space-y-1 text-xs">
            <label htmlFor={projectId} className="block">
              Project in T3 Code
            </label>
            <select
              id={projectId}
              aria-describedby={folderId}
              value={project?.id ?? ""}
              onChange={(event) => {
                setChosenId(event.target.value);
                setIsTicked(null); // It was about the other project
              }}
              className={FIELD}
            >
              {!project && <option value="">{data ? "Choose a project" : "Loading…"}</option>}
              <Projects of={data?.projects.filter(({ isArchived }) => !isArchived)} />
              {data?.projects.some(({ isArchived }) => isArchived) && (
                <optgroup label="Archived">
                  <Projects of={data.projects.filter(({ isArchived }) => isArchived)} />
                </optgroup>
              )}
            </select>
            <p id={folderId} className="break-all text-ink-muted">
              {project?.folder}
            </p>
          </div>
          {space && (
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={isForSpace}
                disabled={!project}
                onChange={(event) => setIsTicked(event.target.checked)}
                className="h-3.5 w-3.5 accent-accent"
              />
              Use it for everything in {space.name}
            </label>
          )}
        </>
      )}
    </FormDialog>
  );
}

function Projects(props: { of?: readonly T3Project[] }) {
  return props.of?.map(({ id, title }) => (
    <option key={id} value={id}>
      {title}
    </option>
  ));
}
