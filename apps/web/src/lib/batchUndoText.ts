import type { BatchUndoSkippedItem, UndoBatchPreview } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import type { UndoBatchResponse } from "./api.ts";

/** Batches at or above this size show a one-line preview before undoing when nothing stays. */
export const LARGE_BATCH_UNDO_THRESHOLD = 10;

export interface NormalizedUndoBatchResponse {
  events: UndoBatchResponse["events"];
  undoBatchId: string | null;
  totalCount: number;
  undoneCount: number;
  alreadyRevertedCount: number;
  skipped: BatchUndoSkippedItem[];
  keptCreated: BatchUndoSkippedItem[];
  isPartial: boolean;
}

export function normalizeUndoBatchResponse(res: UndoBatchResponse): NormalizedUndoBatchResponse {
  const events = res.events ?? [];
  const undoneCount = res.undoneCount ?? events.length;
  const skipped = res.skipped ?? [];
  const keptCreated = res.keptCreated ?? [];
  const alreadyRevertedCount = res.alreadyRevertedCount ?? 0;
  const totalCount =
    res.totalCount ??
    Math.max(undoneCount, undoneCount + alreadyRevertedCount + skipped.length + keptCreated.length);
  const undoBatchId = res.undoBatchId ?? events[0]?.batchId ?? null;
  const isPartial =
    skipped.length > 0 ||
    keptCreated.length > 0 ||
    alreadyRevertedCount > 0 ||
    undoneCount < totalCount;
  return {
    events,
    undoBatchId,
    totalCount,
    undoneCount,
    alreadyRevertedCount,
    skipped,
    keptCreated,
    isPartial,
  };
}

function endWithPeriod(sentence: string): string {
  const trimmed = sentence.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

export function describeBatchUndoOutcome(res: UndoBatchResponse): string {
  const norm = normalizeUndoBatchResponse(res);
  const kept = [...norm.skipped, ...norm.keptCreated];

  if (norm.undoneCount === 0) {
    if (kept.length === 1 && kept[0]) {
      return endWithPeriod(kept[0].reason);
    }
    if (kept.length > 1 && kept[0]) {
      const rest = kept.length - 1;
      return `${endWithPeriod(kept[0].reason)} ${rest} more ${rest === 1 ? "stays" : "stay"} as ${rest === 1 ? "it is" : "they are"}.`;
    }
    if (norm.alreadyRevertedCount > 0) {
      return "Everything in this batch is already back as before.";
    }
    return `Undid ${countOf(0, "change")}`;
  }

  if (!norm.isPartial) {
    return `Undid ${countOf(norm.undoneCount, "change")}`;
  }

  const head = `Undid ${norm.undoneCount} of ${norm.totalCount}`;
  if (kept.length === 0) {
    return norm.alreadyRevertedCount > 0
      ? `${head} (${norm.alreadyRevertedCount} already back as before)`
      : head;
  }
  if (kept.length === 1 && kept[0]) {
    return `${head}. ${endWithPeriod(kept[0].reason)}`;
  }
  const first = kept[0] as BatchUndoSkippedItem;
  const rest = kept.length - 1;
  return `${head}. ${endWithPeriod(first.reason)} ${rest} more ${rest === 1 ? "stays" : "stay"} as ${rest === 1 ? "it is" : "they are"}.`;
}

export function describeBatchUndoPreviewLine(preview: UndoBatchPreview): string {
  const keptCount = preview.skipped.length + preview.keptCreated.length;
  if (preview.undoableCount === 0) {
    if (keptCount > 0) {
      return "Nothing else in this batch can be undone right now.";
    }
    return "Everything in this batch is already back as before.";
  }
  if (keptCount === 0 && preview.alreadyRevertedCount === 0) {
    return `Will undo ${countOf(preview.undoableCount, "change")}.`;
  }
  if (keptCount === 0 && preview.alreadyRevertedCount > 0) {
    return `Will undo ${preview.undoableCount} of ${preview.totalCount} (${preview.alreadyRevertedCount} already back as before).`;
  }
  return `Will undo ${preview.undoableCount} of ${preview.totalCount}.`;
}
