import {
  type Item,
  isSameItemAgent,
  isSilentAgentReturn,
  readAgentStartedAt,
} from "@b4work/contracts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { getStatus } from "./statuses.ts";

export const AGENT_TRACKING_META_KEYS = [
  "agentStartedAt",
  "agentLastSignAt",
  "agentActorId",
  "agentSilentSince",
  "agentSilentLeftAt",
] as const;

const SILENT_MARKER_KEYS = ["agentSilentSince", "agentSilentLeftAt"] as const;

export function isClosed(ctx: Pick<CoreContext, "conn">, item: Item): boolean {
  if (item.completedAt !== null || item.archivedAt !== null) return true;
  const group = item.statusId ? getStatus(ctx, item.statusId)?.group : undefined;
  return group === "done" || group === "canceled";
}

/** Removes all per-assignment agent start, activity, and silence keys from `meta`. */
export function clearAgentTrackingMeta(meta: Record<string, unknown>): Record<string, unknown> {
  let changed = false;
  for (const key of AGENT_TRACKING_META_KEYS) {
    if (key in meta) {
      changed = true;
      break;
    }
  }
  if (!changed) return meta;
  const rest = { ...meta };
  for (const key of AGENT_TRACKING_META_KEYS) {
    delete rest[key];
  }
  return rest;
}

/** Removes transient silent-return / Leave-it markers while keeping start and activity times. */
export function clearSilentAgentMarkers(meta: Record<string, unknown>): Record<string, unknown> {
  if (!("agentSilentSince" in meta) && !("agentSilentLeftAt" in meta)) return meta;
  const rest = { ...meta };
  for (const key of SILENT_MARKER_KEYS) {
    delete rest[key];
  }
  return rest;
}

function touchAgentLastSignInPlace(ctx: CoreContext, item: Item, now: string): void {
  if (item.meta.agentLastSignAt === now && !("agentSilentLeftAt" in item.meta)) return;
  const { agentSilentLeftAt: _omitLeftAt, ...rest } = item.meta;
  const nextMeta = { ...rest, agentLastSignAt: now };
  ctx.conn.db
    .prepare("UPDATE items SET meta_json = ? WHERE id = ?")
    .run(JSON.stringify(nextMeta), item.id);
}

/**
 * Records a sign of life from an agent writing a change or comment on `startItemId` (or one of
 * its subtasks). Walks up `parentId` ancestors and, for each open item started by that same agent:
 * - If the item had been silently returned to the user, automatically reclaims it to `waitingOn: "agent"`.
 * - Otherwise updates `meta.agentLastSignAt` in place (preserving version and avoiding history spam).
 */
export function recordAgentSign(
  ctx: CoreContext,
  startItemId: string | null | undefined,
  options: MutationOptions = {},
): void {
  if (!startItemId || options.actor?.type !== "agent") return;
  const actorId = options.actor.id;
  const now = ctx.nowIso();
  const visited = new Set<string>();
  let cursorId: string | null = startItemId;

  for (let depth = 0; depth < 32 && cursorId; depth += 1) {
    if (visited.has(cursorId)) break;
    visited.add(cursorId);
    const current = ctx.getItem(cursorId);
    if (!current) break;
    const nextParentId = current.parentId;

    if (
      !isClosed(ctx, current) &&
      readAgentStartedAt(current.meta) !== null &&
      isSameItemAgent(current, actorId)
    ) {
      if (isSilentAgentReturn(current)) {
        const nextMeta = {
          ...clearSilentAgentMarkers(current.meta),
          agentLastSignAt: now,
        };
        const { eventSummary: _omitSummary, itemEffects: _omitEffects, ...reclaimOpts } = options;
        ctx.updateItem(
          current.id,
          {
            waitingOn: "agent",
            waitingNote: null,
            meta: nextMeta,
          },
          { ...reclaimOpts, allowInternalAgentFields: true },
        );
      } else if (current.waitingOn === "agent" || current.waitingOn === "me") {
        touchAgentLastSignInPlace(ctx, current, now);
      }
    }

    cursorId = nextParentId;
  }
}
