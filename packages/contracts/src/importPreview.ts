import { countOf, describeCounts } from "./words.ts";

export interface ImportInFileSummaryInput {
  counts: {
    spacesToCreate: number;
    items: number;
    subtasks: number;
    pages: number;
    habits: number;
  };
  inFile?: {
    spaces: number;
    items: number;
    pages: number;
    habits: number;
  };
  alreadyPresent?: {
    items: number;
    pages: number;
    habits: number;
  };
  inTrash?: {
    items: number;
    pages: number;
    habits: number;
    spaces?: number;
  };
  spaceDestinations?: ReadonlyArray<{
    status: "existing" | "new";
  }>;
}

export interface ImportSpaceDestinationLike {
  sourceName: string;
  targetSpaceId: string | null;
  targetName: string;
  status: "existing" | "new";
  matchedBy?: "id" | "name" | "target";
  itemCount: number;
  pageCount?: number;
  habitCount?: number;
}

const NUMBER_FORMAT = new Intl.NumberFormat("en-US");

export function formatImportCount(count: number): string {
  return NUMBER_FORMAT.format(count);
}

function formattedCountOf(count: number, noun: string): string {
  return `${formatImportCount(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function trashPhrase(count: number): string {
  return count === 1
    ? "1 is in the Trash here"
    : `${formatImportCount(count)} are in the Trash here`;
}

function formatInFileLine(
  inFileCount: number,
  wouldAddCount: number,
  noun: string,
  alreadyHere = 0,
  inTrash = 0,
): string | null {
  if (inFileCount <= 0) return null;
  if (inFileCount === wouldAddCount && alreadyHere === 0 && inTrash === 0) return null;
  const details: string[] = [];
  if (alreadyHere > 0) details.push(`${formatImportCount(alreadyHere)} already here`);
  if (inTrash > 0) details.push(trashPhrase(inTrash));
  const detailSuffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  return `${formattedCountOf(inFileCount, noun)} in the file, ${formatImportCount(wouldAddCount)} would be added${detailSuffix}`;
}

/**
 * Plain-language lines showing what is in the file next to what would be added
 * whenever anything is skipped, left out by a limit, already present, or in Trash.
 */
export function describeImportInFileLines(preview: ImportInFileSummaryInput): string[] {
  const { inFile, counts, alreadyPresent, inTrash } = preview;
  if (!inFile) return [];

  const lines: string[] = [];
  const totalItemsToAdd = counts.items + counts.subtasks;
  const itemsLine = formatInFileLine(
    inFile.items,
    totalItemsToAdd,
    "item",
    alreadyPresent?.items ?? 0,
    inTrash?.items ?? 0,
  );
  if (itemsLine) lines.push(itemsLine);

  const pagesLine = formatInFileLine(
    inFile.pages,
    counts.pages,
    "page",
    alreadyPresent?.pages ?? 0,
    inTrash?.pages ?? 0,
  );
  if (pagesLine) lines.push(pagesLine);

  const habitsLine = formatInFileLine(
    inFile.habits,
    counts.habits,
    "habit",
    alreadyPresent?.habits ?? 0,
    inTrash?.habits ?? 0,
  );
  if (habitsLine) lines.push(habitsLine);

  // Only show an in-file vs would-add line for Spaces when Spaces were actually left out or in Trash
  // (existing Space matches are shown clearly in the Space routing section below).
  const resolvedSpaceCount = preview.spaceDestinations?.length ?? counts.spacesToCreate;
  const spacesInTrash = inTrash?.spaces ?? 0;
  if (inFile.spaces > resolvedSpaceCount || spacesInTrash > 0) {
    const spacesLine = formatInFileLine(
      inFile.spaces,
      counts.spacesToCreate,
      "Space",
      0,
      spacesInTrash,
    );
    if (spacesLine) lines.push(spacesLine);
  }

  return lines;
}

export interface ImportSpaceRoutingSummary {
  /** Existing target Spaces listed first, e.g. `"1 item into Работа, which is already here"`. */
  existingLines: string[];
  /** One compact summary line for all new Spaces, e.g. `"583 items into 86 new Spaces"`. */
  newSummary: string | null;
  /** New Spaces in file order, for expanding in UI or compact terminal display. */
  newSpaces: Array<{
    name: string;
    itemCount: number;
    pageCount: number;
    habitCount: number;
  }>;
}

function describeDestinationContents(
  itemCount: number,
  pageCount: number,
  habitCount: number,
): string {
  return describeCounts([
    [itemCount, "item"],
    [pageCount, "page"],
    [habitCount, "habit"],
  ]);
}

/**
 * Formats Space routing for both the Settings preview card and `b4work import --dry-run`:
 * existing target Spaces first, then all new Spaces summarized on one compact line.
 */
export function describeImportSpaceRouting(
  destinations: ReadonlyArray<ImportSpaceDestinationLike> | undefined,
): ImportSpaceRoutingSummary {
  if (!destinations || destinations.length === 0) {
    return { existingLines: [], newSummary: null, newSpaces: [] };
  }

  const existingLines: string[] = [];
  const newSpaces: ImportSpaceRoutingSummary["newSpaces"] = [];
  let totalNewItems = 0;
  let totalNewPages = 0;
  let totalNewHabits = 0;

  for (const dest of destinations) {
    const pageCount = dest.pageCount ?? 0;
    const habitCount = dest.habitCount ?? 0;
    if (dest.status === "existing") {
      const what = describeDestinationContents(dest.itemCount, pageCount, habitCount);
      if (!what) continue;
      const renamedNote =
        dest.matchedBy === "id" &&
        dest.sourceName.trim().toLowerCase() !== dest.targetName.trim().toLowerCase()
          ? ` (named "${dest.sourceName}" in the file)`
          : "";
      existingLines.push(`${what} into ${dest.targetName}, which is already here${renamedNote}`);
    } else {
      totalNewItems += dest.itemCount;
      totalNewPages += pageCount;
      totalNewHabits += habitCount;
      newSpaces.push({
        name: dest.targetName,
        itemCount: dest.itemCount,
        pageCount,
        habitCount,
      });
    }
  }

  let newSummary: string | null = null;
  if (newSpaces.length > 0) {
    const what = describeDestinationContents(totalNewItems, totalNewPages, totalNewHabits);
    const spaceCountText = countOf(newSpaces.length, "new Space");
    newSummary = what ? `${what} into ${spaceCountText}` : spaceCountText;
  }

  return { existingLines, newSummary, newSpaces };
}

/**
 * Quiet informational note shown when imported due dates included a time of day.
 */
export function describeImportDueTimeNote(dueTimesNormalized: number | undefined): string | null {
  if (!dueTimesNormalized || dueTimesNormalized <= 0) return null;
  return `${formattedCountOf(dueTimesNormalized, "due date")} had a time of day; B4Work keeps the day.`;
}

/**
 * Quiet informational note shown when imported finished items had no completion date
 * and therefore will not be counted in Metrics or Weekly review.
 */
export function describeImportUndatedCompletedNote(
  undatedCompletedCount: number | undefined,
): string | null {
  if (!undatedCompletedCount || undatedCompletedCount <= 0) return null;
  return undatedCompletedCount === 1
    ? "1 finished item has no date, so it isn't counted in Metrics."
    : `${formatImportCount(undatedCompletedCount)} finished items have no date, so they aren't counted in Metrics.`;
}

/**
 * Formats what an import preview skips, preferring specific labels (such as "2 archived cards")
 * over the generic "2 rows" fallback.
 */
export function describeImportSkipped(
  skippedCount: number,
  skippedSummary?: string,
): string | null {
  if (skippedCount <= 0) return null;
  return skippedSummary?.trim() ? skippedSummary.trim() : countOf(skippedCount, "row");
}
