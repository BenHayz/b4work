import type { CoreContext } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { FIELD_LABELS } from "./fieldChanges.ts";
import { deepEqual } from "./mappers.ts";
import { hashText, isTextEdit } from "./textEdit.ts";

/**
 * Computes active undone event sequences by walking `undoes_seq` links in reverse `seq` order
 * so Undo -> Redo -> Undo chains compute exact parity with `listEvents` and `undoEvent`.
 */
export function getActiveUndoState(ctx: CoreContext): {
  undoneSeqs: Set<number>;
  activeUndoIdByTargetSeq: Map<number, string>;
} {
  const undoRows = ctx.conn.db
    .prepare(
      "SELECT seq, id, undoes_seq, redacted_at FROM event_log WHERE undoes_seq IS NOT NULL ORDER BY seq DESC",
    )
    .all() as Array<{ seq: number; id: string; undoes_seq: number; redacted_at: string | null }>;

  const undoneSeqs = new Set<number>();
  const activeUndoIdByTargetSeq = new Map<number, string>();
  for (const row of undoRows) {
    if (!undoneSeqs.has(row.seq)) {
      undoneSeqs.add(row.undoes_seq);
      if (row.redacted_at === null && !activeUndoIdByTargetSeq.has(row.undoes_seq)) {
        activeUndoIdByTargetSeq.set(row.undoes_seq, row.id);
      }
    }
  }
  return { undoneSeqs, activeUndoIdByTargetSeq };
}

export function getActiveUndoneSeqs(ctx: CoreContext): Set<number> {
  return getActiveUndoState(ctx).undoneSeqs;
}

/** Whether one change is undone right now. Quicker than looking at all of them. */
export function isUndone(ctx: CoreContext, seq: number): boolean {
  const undos = ctx.conn.db
    .prepare("SELECT seq FROM event_log WHERE undoes_seq = ?")
    .all(seq) as Array<{ seq: number }>;
  return undos.some((undo) => !isUndone(ctx, undo.seq));
}

const TIMESTAMP_STATE_KEYS = new Set(["archivedAt", "completedAt", "deletedAt"]);

function normalizeMetaForUndoCompare(val: unknown): unknown {
  if (!val || typeof val !== "object" || Array.isArray(val)) return val;
  const rec = val as Record<string, unknown>;
  if (!("agentLastSignAt" in rec) && !("agentSilentLeftAt" in rec)) return val;
  const { agentLastSignAt: _omitLastSign, agentSilentLeftAt: _omitSilentLeft, ...rest } = rec;
  return rest;
}

/** Whether a current field value still matches the post-change value recorded by an event. */
export function matchesAfterValue(
  actualVal: unknown,
  expectedAfter: unknown,
  key?: string,
): boolean {
  if (isTextEdit(expectedAfter) && typeof actualVal === "string") {
    return hashText(actualVal) === expectedAfter.sha256;
  }
  if (key === "meta") {
    return deepEqual(
      normalizeMetaForUndoCompare(actualVal),
      normalizeMetaForUndoCompare(expectedAfter),
    );
  }
  return deepEqual(actualVal, expectedAfter);
}

/**
 * Whether a current field value already matches the pre-change value recorded by an event
 * (e.g., an item archived by a batch was already unarchived by hand).
 */
export function matchesBeforeValue(
  key: string,
  actualVal: unknown,
  targetBefore: unknown,
): boolean {
  if (isTextEdit(targetBefore) && typeof actualVal === "string") {
    return hashText(actualVal) === targetBefore.sha256;
  }
  if (TIMESTAMP_STATE_KEYS.has(key)) {
    const actualPresent = actualVal !== null && actualVal !== undefined;
    const beforePresent = targetBefore !== null && targetBefore !== undefined;
    return actualPresent === beforePresent;
  }
  if (key === "meta") {
    return deepEqual(
      normalizeMetaForUndoCompare(actualVal),
      normalizeMetaForUndoCompare(targetBefore),
    );
  }
  return deepEqual(actualVal, targetBefore);
}

/** Stops an undo that would also take back a later change. */
export function assertNoPatchConflict(
  current: Record<string, unknown>,
  expectedAfter: Record<string, unknown>,
  entityTitle?: string,
): void {
  const title = entityTitle?.trim() || undefined;
  for (const [key, expectedVal] of Object.entries(expectedAfter)) {
    if (key === "deletedAt") {
      const actualDeleted = current.deletedAt !== null && current.deletedAt !== undefined;
      const expectedDeleted = expectedVal !== null && expectedVal !== undefined;
      if (expectedDeleted && !actualDeleted) {
        const message = title
          ? `"${title}" was already restored, so there is nothing to undo.`
          : "This was already restored, so there is nothing to undo.";
        throw new B4WorkError("CONFLICT", message, {
          field: key,
          ...(title ? { entityTitle: title } : {}),
        });
      }
      if (!expectedDeleted && actualDeleted) {
        const message = title
          ? `"${title}" was already deleted again, so there is nothing to undo.`
          : "This was already deleted again, so there is nothing to undo.";
        throw new B4WorkError("CONFLICT", message, {
          field: key,
          ...(title ? { entityTitle: title } : {}),
        });
      }
      if (expectedVal === "NON_NULL") continue;
      if (!matchesAfterValue(current.deletedAt ?? null, expectedVal, key)) {
        const message = title
          ? `Can't undo this: "${title}" was deleted again later. Undo that first.`
          : "Can't undo this: it was deleted again later. Undo that first.";
        throw new B4WorkError("CONFLICT", message, {
          field: key,
          ...(title ? { entityTitle: title } : {}),
        });
      }
      continue;
    }
    const actualVal = current[key] ?? null;
    if (!matchesAfterValue(actualVal, expectedVal, key)) {
      const fieldName = FIELD_LABELS[key] ?? key;
      const message = title
        ? `Can't undo this: "${fieldName}" on "${title}" was changed again later. Undo that first.`
        : `Can't undo this: "${fieldName}" was changed again later. Undo that first.`;
      throw new B4WorkError("CONFLICT", message, {
        field: key,
        ...(title ? { entityTitle: title } : {}),
      });
    }
  }
}
