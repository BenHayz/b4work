import type { Space, SpaceGitStatus } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useSaveSpace } from "../lib/useSaveSpace.ts";
import { SettingsCard } from "../settings/SettingsCard.tsx";
import { SavedInput } from "../ui/SavedInput.tsx";

/** What Git says about a folder, in a sentence. */
function describeFolder(repo: SpaceGitStatus): string {
  if (!repo.available) return repo.error ?? "B4Work can't open this folder.";
  if (repo.unborn) return "There are no commits in it yet.";
  const place = repo.branch ? `On the branch “${repo.branch}”` : `At the commit ${repo.headShort}`;
  return `${place}, ${
    repo.totalChangedFiles > 0
      ? `with ${countOf(repo.totalChangedFiles, "changed file")}`
      : "without changes"
  }.`;
}

/** Where the code of a project is on this computer. */
export function ProjectFolder({ space }: { space: Space }) {
  const { id, repoPath } = space;
  const inputId = useId();
  const { save } = useSaveSpace(space);
  const { data, error } = useQuery({
    queryKey: queryKeys.spaceRepo(id, repoPath),
    queryFn: () => api.getSpaceRepo(id),
    enabled: repoPath !== null,
    staleTime: 30_000,
  });
  const repo = data?.repo;
  const isWrong = error !== null || repo?.available === false;
  return (
    <SettingsCard
      title="Project folder"
      description="For a project with code in a Git repository. The page of the Space then shows its branch and what has changed."
    >
      <div className="flex flex-col gap-1.5 text-xs text-ink-secondary">
        <label htmlFor={inputId}>Folder on this computer</label>
        <SavedInput
          framed
          dir="ltr"
          id={inputId}
          aria-describedby={`${inputId}-state`}
          aria-invalid={isWrong}
          placeholder="Path to the folder"
          value={repoPath ?? ""}
          onSave={(path) =>
            save(
              { repoPath: path || null },
              path
                ? `Changed the project folder of “${space.name}”`
                : `Removed the project folder of “${space.name}”`,
            )
          }
        />
        <output
          id={`${inputId}-state`}
          className={`break-words empty:hidden ${isWrong ? "text-danger" : ""}`}
        >
          {repoPath === null
            ? null
            : error
              ? error.message
              : repo
                ? describeFolder(repo)
                : "Looking at the folder…"}
        </output>
      </div>
    </SettingsCard>
  );
}
