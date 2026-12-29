import type { SpaceExternalLinkedPagesGroup } from "@b4work/contracts";
import { formatSingleEndedRepeatNote } from "@b4work/contracts/recurrence";
import { capitalize, countOf } from "@b4work/contracts/words";

const listFormat = new Intl.ListFormat("en");
const quote = (name: string) => `"${name}"`;

/** Plain-language sentence for Space-local labels, projects, and/or cycles that stayed in the old Space. */
export function formatStayedBehind(
  droppedLabels: readonly string[] | undefined,
  droppedCycles: readonly string[] | undefined,
  oldSpaceName: string | null | undefined,
  options: { multipleSpaces?: boolean; droppedProjects?: readonly string[] } = {},
): string | null {
  const labels = droppedLabels ?? [];
  const projects = options.droppedProjects ?? [];
  const cycles = droppedCycles ?? [];
  const parts: string[] = [];

  if (labels.length === 1) {
    parts.push(`the label ${quote(labels[0] as string)}`);
  } else if (labels.length > 1) {
    parts.push(`the labels ${listFormat.format(labels.map(quote))}`);
  }

  if (projects.length === 1) {
    parts.push(`the project ${quote(projects[0] as string)}`);
  } else if (projects.length > 1) {
    parts.push(`the projects ${listFormat.format(projects.map(quote))}`);
  }

  if (cycles.length === 1) {
    parts.push(`the cycle ${quote(cycles[0] as string)}`);
  } else if (cycles.length > 1) {
    parts.push(`the cycles ${listFormat.format(cycles.map(quote))}`);
  }

  if (parts.length === 0) return null;

  const where = oldSpaceName
    ? `in ${oldSpaceName}`
    : options.multipleSpaces
      ? "in their previous Spaces"
      : "in the old Space";
  return `${capitalize(listFormat.format(parts))} stayed ${where}.`;
}

/** Plain-language sentence for parent item(s) a moved subtask was detached from. */
export function formatDetachedFromParents(
  parents: readonly string[] | undefined,
  itemCount = 1,
): string | null {
  const names = parents ?? [];
  if (names.length === 0) return null;
  if (names.length === 1) {
    return itemCount === 1
      ? `It is no longer a subtask of ${quote(names[0] as string)}.`
      : `No longer subtasks of ${quote(names[0] as string)}.`;
  }
  return `No longer subtasks of ${listFormat.format(names.map(quote))}.`;
}

/** Plain-language toast message after moving an item to another Space (or out of its Space). */
export function formatMoveItemToast(params: {
  title: string;
  targetSpaceName: string | null;
  oldSpaceName?: string | null;
  affectedSubtasks?: number;
  movedPagesCount?: number;
  droppedLabels?: readonly string[];
  droppedCycleName?: string | null;
  droppedCycles?: readonly string[];
  droppedProjectName?: string | null;
  droppedProjects?: readonly string[];
  detachedFromParentTitle?: string | null;
  archivedBecauseNoCanceledStatus?: boolean;
  endedRepeat?: boolean;
  endedRepeatCount?: number;
}): string {
  const subtasks = params.affectedSubtasks ?? 0;
  const pages = params.movedPagesCount ?? 0;

  let extras = "";
  if (subtasks > 0 && pages > 0) {
    extras = `, ${countOf(subtasks, "subtask")}, and ${countOf(pages, "page")}`;
  } else if (subtasks > 0) {
    extras = ` and its ${countOf(subtasks, "subtask")}`;
  } else if (pages === 1) {
    extras = " and its page";
  } else if (pages > 1) {
    extras = ` and ${countOf(pages, "page")}`;
  }

  const base = params.targetSpaceName
    ? `Moved "${params.title}"${extras} to ${params.targetSpaceName}`
    : `Took "${params.title}"${extras} out of its Space`;

  const notes: string[] = [];
  if (params.detachedFromParentTitle) {
    notes.push(`It is no longer a subtask of ${quote(params.detachedFromParentTitle)}.`);
  }
  if (params.archivedBecauseNoCanceledStatus) {
    notes.push(
      params.targetSpaceName
        ? `Archived it because ${params.targetSpaceName} has no canceled status.`
        : "Archived it because items without a Space have no canceled status.",
    );
  }
  const repeatNote = formatSingleEndedRepeatNote(params);
  if (repeatNote) {
    notes.push(repeatNote);
  }

  const cycles =
    params.droppedCycles && params.droppedCycles.length > 0
      ? params.droppedCycles
      : params.droppedCycleName
        ? [params.droppedCycleName]
        : [];
  const projects =
    params.droppedProjects && params.droppedProjects.length > 0
      ? params.droppedProjects
      : params.droppedProjectName
        ? [params.droppedProjectName]
        : [];
  const stayed = formatStayedBehind(params.droppedLabels, cycles, params.oldSpaceName, {
    droppedProjects: projects,
  });
  if (stayed) notes.push(stayed);

  return notes.length > 0 ? `${base}. ${notes.join(" ")}` : base;
}

/** Plain-language warning in Delete Space dialog for pages linked to items outside this Space. */
export function formatExternalLinkedPagesWarning(group: SpaceExternalLinkedPagesGroup): string {
  const pages = countOf(group.pageCount, "page");
  const verb = group.pageCount === 1 ? "belongs" : "belong";
  const items = group.itemCount === 1 ? "an item" : "items";
  const where = group.spaceName ? `in ${group.spaceName}` : "with no Space";
  return `${pages} ${verb} to ${items} ${where}.`;
}
