import { randomUUID } from "node:crypto";
import {
  type ApproveSafeProposalsInput,
  type ApproveSafeProposalsResult,
  applyFindReplace,
  type CreateItemsPlanInput,
  CreateItemsPlanInputSchema,
  type CreateProposalInput,
  computeLineDiff,
  extractPureAppend,
  type FieldChange,
  formatLineDiffSummary,
  formatPlanApprovalChangesNote,
  HANDED_IN,
  type Item,
  type ItemLink,
  MAX_PROPOSAL_TEXT_DIFF_BYTES,
  nextOccurrenceForItem,
  normalizeItemLinkKey,
  normalizeStartTime,
  type Page,
  type PlanItemEdit,
  PlanItemEditSchema,
  type Proposal,
  type ProposalBasedOn,
  type ProposalDiffSummary,
  type ProposalFullText,
  type ProposalPlan,
  type ProposalPlanItem,
  type ProposalPlanSubtask,
  type ProposalStatus,
  type ProposalTextDiff,
  parseScheduledForInput,
  readItemLinks,
  readItemStartTime,
  readSpaceAgentInstructions,
  reconcileScheduleAndWaiting,
  type Space,
  STANDING_ORDER_ALLOWED_COMMANDS,
  type StatusGroup,
  type WaitingOn,
} from "@b4work/contracts";
import {
  STATUS_KINDS,
  subtaskStatusName,
  usesSpaceStatusesForSubtasks,
} from "@b4work/contracts/statuses";
import { countOf } from "@b4work/contracts/words";
import { findInProgressTransitionStatusId } from "./agentWork.ts";
import type { AgentSpaceScope, CoreContext, MutationOptions } from "./context.ts";
import { waitingOnAfterLater } from "./deadlines.ts";
import { readItemEmailMeta } from "./emailText.ts";
import { B4WorkError } from "./errors.ts";
import {
  clipText,
  FIELD_LABELS,
  formatFieldValue,
  formatItemLinkDisplay,
  GONE,
  LONG_TEXT_CLIP,
  type NameOf,
  nameLookup,
  pushChangedField,
  pushCustomFieldChanges,
  subtaskStatusLookup,
} from "./fieldChanges.ts";
import { peekDefaultSpaceId } from "./inbox.ts";
import { createItemUpdateEffects } from "./items.ts";
import { deepEqual, mapProposalRow, type ProposalRow, safeJsonParse } from "./mappers.ts";
import { type AgentAccess, getAgentAccess } from "./modules.ts";
import { markdownToPlainText } from "./plainText.ts";
import {
  classifyItemUpdateAction,
  describeAffectedItems,
  describeProposalNotes,
  isSpaceInAgentScope,
  readPayloadIds,
} from "./proposalAffected.ts";
import { getFieldDefinition, listSpaces, parseSpaceItemTemplates } from "./spaces.ts";
import {
  findMatchingStandingOrder,
  isProposalPayloadSafeForAutoApprove,
  isStandingOrderWithinHourlyLimit,
} from "./standingOrders.ts";
import { getStatus } from "./statuses.ts";

const SAFE_PROPOSAL_COMMAND_SET = new Set<string>(STANDING_ORDER_ALLOWED_COMMANDS);

function proposalSpaceMatchClause(spaceId: string): { clause: string; params: string[] } {
  return {
    clause: `(
      p.space_id = ?
      OR json_extract(p.payload_json, '$.spaceId') = ?
      OR json_extract(p.payload_json, '$.patch.spaceId') = ?
      OR EXISTS (
        SELECT 1
        FROM json_each(
          CASE WHEN json_type(p.payload_json, '$.ids') = 'array'
               THEN json_extract(p.payload_json, '$.ids')
               ELSE '[]' END
        ) j
        JOIN items i ON i.id = j.value
        WHERE i.space_id = ?
      )
      OR EXISTS (
        SELECT 1
        FROM json_each(
          CASE WHEN json_type(p.payload_json, '$.itemIds') = 'array'
               THEN json_extract(p.payload_json, '$.itemIds')
               ELSE '[]' END
        ) j
        JOIN items i ON i.id = j.value
        WHERE i.space_id = ?
      )
      OR EXISTS (
        SELECT 1
        FROM json_each(
          CASE WHEN json_type(p.payload_json, '$.moves') = 'array'
               THEN json_extract(p.payload_json, '$.moves')
               ELSE '[]' END
        ) j
        JOIN items i ON i.id = json_extract(j.value, '$.id')
        WHERE i.space_id = ?
      )
      OR EXISTS (
        SELECT 1
        FROM items i
        WHERE i.id IN (
          json_extract(p.payload_json, '$.id'),
          json_extract(p.payload_json, '$.itemId')
        )
        AND i.space_id = ?
      )
      OR EXISTS (
        SELECT 1
        FROM json_each(
          CASE WHEN json_type(p.payload_json, '$.items') = 'array'
               THEN json_extract(p.payload_json, '$.items')
               ELSE '[]' END
        ) j
        WHERE json_extract(j.value, '$.spaceId') = ?
      )
      OR EXISTS (
        SELECT 1
        FROM pages pg
        WHERE pg.id = json_extract(p.payload_json, '$.id')
        AND pg.space_id = ?
      )
      OR EXISTS (
        SELECT 1
        FROM lists lst
        WHERE lst.id = json_extract(p.payload_json, '$.id')
        AND lst.space_id = ?
      )
    )`,
    params: [
      spaceId,
      spaceId,
      spaceId,
      spaceId,
      spaceId,
      spaceId,
      spaceId,
      spaceId,
      spaceId,
      spaceId,
    ],
  };
}

function proposalTouchesSpace(ctx: CoreContext, proposalId: string, spaceId: string): boolean {
  const { clause, params } = proposalSpaceMatchClause(spaceId);
  const row = ctx.conn.db
    .prepare(`SELECT 1 AS hit FROM proposals p WHERE p.id = ? AND ${clause} LIMIT 1`)
    .get(proposalId, ...params) as { hit: number } | undefined;
  return Boolean(row);
}

function getArchivedSpaceIds(ctx: CoreContext): Set<string> {
  const rows = ctx.conn.db
    .prepare("SELECT id FROM spaces WHERE deleted_at IS NULL AND archived_at IS NOT NULL")
    .all() as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

function isProposalAccessibleForAgents(
  ctx: CoreContext,
  proposal: Pick<Proposal, "spaceId" | "commandId" | "payload" | "basedOnItemId">,
  access: AgentAccess,
): boolean {
  const spaceIds = resolveProposalSpaceIds(ctx, proposal);
  return spaceIds.length > 0 && spaceIds.every((sid) => access.canAccessSpace(sid));
}

function proposalTouchesArchivedSpace(
  ctx: CoreContext,
  proposal: Pick<Proposal, "spaceId" | "commandId" | "payload">,
  archivedSpaceIds: ReadonlySet<string>,
): boolean {
  if (archivedSpaceIds.size === 0) return false;
  const spaceIds = resolveProposalSpaceIds(ctx, {
    spaceId: proposal.spaceId,
    commandId: proposal.commandId,
    payload: proposal.payload,
  });
  return spaceIds.some((sid) => sid !== null && archivedSpaceIds.has(sid));
}

export function listProposals(
  ctx: CoreContext,
  filter: {
    status?: ProposalStatus | "all";
    spaceId?: string | null;
    itemId?: string;
    pageId?: string;
    limit?: number;
  } = {},
): Proposal[] {
  const access = getAgentAccess(ctx);
  if (access.globalMode === "disabled") return [];
  if (filter.spaceId === null && !access.allowsGlobal) return [];
  if (typeof filter.spaceId === "string" && !access.canAccessSpace(filter.spaceId)) return [];

  const clauses: string[] = ["(p.space_id IS NULL OR sp.deleted_at IS NULL)"];
  const params: Array<string | number | null> = [];

  // Where agents were switched off, nobody can answer their requests
  const offIn = listSpaces(ctx).filter(({ id }) => !access.canAccessSpace(id));
  if (offIn.length > 0) {
    clauses.push(`(p.space_id IS NULL OR p.space_id NOT IN (${offIn.map(() => "?").join(", ")}))`);
    params.push(...offIn.map(({ id }) => id));
  }
  if (filter.status && filter.status !== "all") {
    clauses.push("p.status = ?");
    params.push(filter.status);
    if (filter.status === "pending") {
      clauses.push("(p.space_id IS NULL OR sp.archived_at IS NULL)");
    }
  }
  if (filter.spaceId !== undefined) {
    if (filter.spaceId === null) {
      clauses.push("p.space_id IS NULL");
    } else {
      const match = proposalSpaceMatchClause(filter.spaceId);
      clauses.push(match.clause);
      params.push(...match.params);
    }
  }
  if (filter.itemId !== undefined) {
    const id = filter.itemId;
    clauses.push(
      `(
        json_extract(p.payload_json, '$.itemId') = ?
        OR (
          (
            p.command_id LIKE 'items.%'
            OR p.command_id LIKE 'intake.%'
            OR p.command_id LIKE 'today.%'
            OR p.command_id = 'fields.set_values'
            OR p.command_id LIKE 'agents.%'
          )
          AND json_extract(p.payload_json, '$.id') = ?
        )
        OR EXISTS (
          SELECT 1
          FROM json_each(
            CASE WHEN json_type(p.payload_json, '$.ids') = 'array'
                 THEN json_extract(p.payload_json, '$.ids')
                 ELSE '[]' END
          ) j
          WHERE j.value = ?
        )
        OR EXISTS (
          SELECT 1
          FROM json_each(
            CASE WHEN json_type(p.payload_json, '$.itemIds') = 'array'
                 THEN json_extract(p.payload_json, '$.itemIds')
                 ELSE '[]' END
          ) j
          WHERE j.value = ?
        )
        OR EXISTS (
          SELECT 1
          FROM json_each(
            CASE WHEN json_type(p.payload_json, '$.moves') = 'array'
                 THEN json_extract(p.payload_json, '$.moves')
                 ELSE '[]' END
          ) j
          WHERE json_extract(j.value, '$.id') = ?
        )
      )`,
    );
    params.push(id, id, id, id, id);
  }
  if (filter.pageId !== undefined) {
    const id = filter.pageId;
    const page = ctx.getPage(id);
    if (page && page.kind === "daily_log" && page.dateKey) {
      clauses.push(
        `(
          (p.command_id IN ('pages.update', 'pages.delete') AND json_extract(p.payload_json, '$.id') = ?)
          OR (
            p.command_id = 'pages.upsert_daily_log'
            AND json_extract(p.payload_json, '$.dateKey') = ?
            AND p.space_id IS ?
          )
        )`,
      );
      params.push(id, page.dateKey, page.spaceId);
    } else {
      clauses.push(
        "(p.command_id IN ('pages.update', 'pages.delete') AND json_extract(p.payload_json, '$.id') = ?)",
      );
      params.push(id);
    }
  }

  const where = `WHERE ${clauses.join(" AND ")}`;
  const limit = Math.max(1, Math.min(filter.limit ?? 50, 200));
  const archivedSpaceIds = getArchivedSpaceIds(ctx);
  const stmt = ctx.conn.db.prepare(
    `SELECT p.*
     FROM proposals p
     LEFT JOIN spaces sp ON sp.id = p.space_id
     ${where}
     ORDER BY CASE p.status WHEN 'pending' THEN 0 ELSE 1 END ASC, COALESCE(p.resolved_at, p.created_at) DESC, p.created_at DESC
     LIMIT ? OFFSET ?`,
  );

  const visible: Proposal[] = [];
  const chunkSize = Math.max(limit * 2, 100);
  let offset = 0;
  while (visible.length < limit) {
    const rows = stmt.all(...params, chunkSize, offset) as unknown as ProposalRow[];
    if (rows.length === 0) break;
    for (const row of rows) {
      const proposal = mapProposalRow(row);
      if (!isProposalAccessibleForAgents(ctx, proposal, access)) continue;
      if (
        proposal.status === "pending" &&
        proposalTouchesArchivedSpace(ctx, proposal, archivedSpaceIds)
      ) {
        continue;
      }
      visible.push(proposal);
      if (visible.length >= limit) break;
    }
    if (rows.length < chunkSize) break;
    offset += rows.length;
  }

  return visible;
}

export function countWaitingProposalsForSpace(ctx: CoreContext, spaceId: string): number {
  const access = getAgentAccess(ctx);
  if (!access.canAccessSpace(spaceId)) return 0;
  const archivedSpaceIds = getArchivedSpaceIds(ctx);
  if (archivedSpaceIds.has(spaceId)) return 0;

  const match = proposalSpaceMatchClause(spaceId);
  const rows = ctx.conn.db
    .prepare(
      `SELECT p.*
       FROM proposals p
       LEFT JOIN spaces sp ON sp.id = p.space_id
       WHERE p.status = 'pending'
         AND (p.space_id IS NULL OR (sp.deleted_at IS NULL AND sp.archived_at IS NULL))
         AND ${match.clause}`,
    )
    .all(...match.params) as unknown as ProposalRow[];
  let waiting = 0;
  for (const row of rows) {
    const proposal = mapProposalRow(row);
    if (!isProposalAccessibleForAgents(ctx, proposal, access)) continue;
    if (proposalTouchesArchivedSpace(ctx, proposal, archivedSpaceIds)) continue;
    waiting += 1;
  }
  return waiting;
}

/** How many requests a person can answer now. */
export function countWaitingProposals(ctx: CoreContext): number {
  const access = getAgentAccess(ctx);
  if (access.globalMode === "disabled") return 0;
  const archivedSpaceIds = getArchivedSpaceIds(ctx);
  const rows = ctx.conn.db
    .prepare(
      `SELECT p.*
       FROM proposals p
       LEFT JOIN spaces sp ON sp.id = p.space_id
       WHERE p.status = 'pending'
         AND (p.space_id IS NULL OR (sp.deleted_at IS NULL AND sp.archived_at IS NULL))`,
    )
    .all() as unknown as ProposalRow[];
  let total = 0;
  for (const row of rows) {
    const proposal = mapProposalRow(row);
    if (!isProposalAccessibleForAgents(ctx, proposal, access)) continue;
    if (proposalTouchesArchivedSpace(ctx, proposal, archivedSpaceIds)) continue;
    total += 1;
  }
  return total;
}

export function listAllProposalsForExport(ctx: CoreContext): Proposal[] {
  const rows = ctx.conn.db
    .prepare("SELECT * FROM proposals ORDER BY created_at DESC")
    .all() as unknown as ProposalRow[];
  return rows.map(mapProposalRow);
}

export function getProposal(ctx: CoreContext, id: string): Proposal | null {
  const row = ctx.conn.db.prepare("SELECT * FROM proposals WHERE id = ?").get(id) as unknown as
    | ProposalRow
    | undefined;
  return row ? mapProposalRow(row) : null;
}

function derivesTaintFromPayload(ctx: CoreContext, payload: Record<string, unknown>): boolean {
  const candidateIds = new Set<string>();
  const collectId = (val: unknown) => {
    if (typeof val === "string" && val.trim().length > 0) {
      candidateIds.add(val.trim());
    }
  };
  collectId(payload.itemId);
  collectId(payload.id);
  collectId(payload.parentId);
  collectId(payload.linkedItemId);
  if (Array.isArray(payload.ids)) {
    for (const v of payload.ids) collectId(v);
  }
  if (Array.isArray(payload.blockedByIds)) {
    for (const v of payload.blockedByIds) collectId(v);
  }
  if (Array.isArray(payload.moves)) {
    for (const mv of payload.moves) {
      if (mv && typeof mv === "object" && "id" in mv) {
        collectId((mv as { id?: unknown }).id);
      }
    }
  }
  if (Array.isArray(payload.items)) {
    for (const item of payload.items) {
      if (!item || typeof item !== "object") continue;
      const rec = item as {
        parentId?: unknown;
        blockedByIds?: unknown;
        subtasks?: Array<{ blockedByIds?: unknown }>;
      };
      collectId(rec.parentId);
      if (Array.isArray(rec.blockedByIds)) {
        for (const v of rec.blockedByIds) collectId(v);
      }
      if (Array.isArray(rec.subtasks)) {
        for (const sub of rec.subtasks) {
          if (sub && typeof sub === "object" && Array.isArray(sub.blockedByIds)) {
            for (const v of sub.blockedByIds) collectId(v);
          }
        }
      }
    }
  }
  if (candidateIds.size === 0) return false;

  const ids = Array.from(candidateIds);
  const placeholders = ids.map(() => "?").join(", ");
  // Auto-taint whenever a proposal targets a `source = 'sense'` item, ANY ancestor or active
  // descendant at any depth, or a page linked to one!
  const senseHit = ctx.conn.db
    .prepare(
      `WITH RECURSIVE seed(id) AS (
         SELECT id FROM items WHERE id IN (${placeholders})
         UNION
         SELECT linked_item_id FROM pages WHERE id IN (${placeholders}) AND linked_item_id IS NOT NULL
       ),
       ancestors(id, parent_id, source, depth) AS (
         SELECT i.id, i.parent_id, i.source, 0
         FROM items i
         JOIN seed s ON s.id = i.id
         UNION ALL
         SELECT p.id, p.parent_id, p.source, a.depth + 1
         FROM items p
         JOIN ancestors a ON a.parent_id = p.id
         WHERE a.depth < 32
       ),
       descendants(id, source, depth) AS (
         SELECT i.id, i.source, 0
         FROM items i
         JOIN seed s ON s.id = i.id
         UNION ALL
         SELECT child.id, child.source, d.depth + 1
         FROM items child
         JOIN descendants d ON child.parent_id = d.id
         WHERE child.deleted_at IS NULL AND d.depth < 32
       )
       SELECT 1 FROM ancestors WHERE source = 'sense'
       UNION ALL
       SELECT 1 FROM descendants WHERE source = 'sense'
       LIMIT 1`,
    )
    .get(...ids, ...ids);
  return Boolean(senseHit);
}

function isItemDescriptionRewrittenByAgent(ctx: CoreContext, itemId: string): boolean {
  return Boolean(
    ctx.conn.db
      .prepare(
        `SELECT 1 FROM event_log
         WHERE entity_type = 'item' AND entity_id = ? AND actor_type = 'agent'
           AND json_type(patch_after_json, '$.description') IS NOT NULL
         LIMIT 1`,
      )
      .get(itemId),
  );
}

/**
 * Auto-taints a proposal when its `basedOnItemId` points to an outside (`source = 'sense'`) item,
 * EXCEPT when that item is a verified approved-sender email written solely by the approved sender
 * (no forwarded/quoted text and not rewritten by an agent). That way, asking to delete an item
 * because the user themselves emailed "you can delete the old offer" still requires approval, but
 * only one click instead of two — while any forwarded, calendar, GitHub, or legacy outside item
 * always forces two-step tainted approval.
 */
function derivesTaintFromSource(ctx: CoreContext, basedOnItemId: string | null): boolean {
  if (!basedOnItemId) return false;
  const sourceItem = ctx.getItem(basedOnItemId);
  if (!sourceItem) return false;

  const ancestorSense = ctx.conn.db
    .prepare(
      `WITH RECURSIVE ancestors(id, parent_id, source, depth) AS (
         SELECT id, parent_id, source, 0 FROM items WHERE id = ?
         UNION ALL
         SELECT p.id, p.parent_id, p.source, a.depth + 1
         FROM items p
         JOIN ancestors a ON a.parent_id = p.id
         WHERE a.depth < 32
       )
       SELECT id, depth FROM ancestors WHERE source = 'sense' ORDER BY depth ASC`,
    )
    .all(basedOnItemId) as Array<{ id: string; depth: number }>;

  if (ancestorSense.length === 0) return false;
  // If any ancestor above the source item itself is also from outside, fail closed
  if (ancestorSense.some((row) => row.depth > 0)) return true;

  if (sourceItem.meta?.connector !== "email") return true;
  const emailMeta = readItemEmailMeta(sourceItem);
  if (!emailMeta?.approvedSender) return true;
  if (emailMeta.forwarded && emailMeta.forwarded.trim().length > 0) return true;
  if (emailMeta.hasForwardedFollowup) return true;
  if (!emailMeta.wrote || emailMeta.wrote.trim().length === 0) return true;
  if (isItemDescriptionRewrittenByAgent(ctx, sourceItem.id)) return true;
  return false;
}

/** Whether a proposal sets or modifies a Space's `agentInstructions` (never allowed from outside text). */
function proposalSetsSpaceInstructions(
  commandId: string,
  payload: Record<string, unknown>,
): boolean {
  if (commandId === "spaces.create") {
    return typeof payload.instructions === "string" && payload.instructions.trim().length > 0;
  }
  if (commandId === "spaces.update") {
    const settings = payload.settings;
    return Boolean(
      settings &&
        typeof settings === "object" &&
        !Array.isArray(settings) &&
        Object.hasOwn(settings, "agentInstructions"),
    );
  }
  return false;
}

function computeDerivedTaint(
  ctx: CoreContext,
  input: Pick<CreateProposalInput, "tainted" | "payload" | "basedOnItemId">,
): boolean {
  const payload = input.payload ?? {};
  const basedOnItemId = input.basedOnItemId ?? null;
  return (
    Boolean(input.tainted) ||
    derivesTaintFromPayload(ctx, payload) ||
    derivesTaintFromSource(ctx, basedOnItemId)
  );
}

function assertIdempotencyReplayMatches(
  existing: Proposal,
  expected: {
    idempotencyKey: string;
    commandId: string;
    payload: Record<string, unknown>;
    requestedBy: string;
    spaceId: string | null;
    basedOnItemId: string | null;
    derivedTainted: boolean;
  },
): void {
  if (
    existing.commandId !== expected.commandId ||
    !deepEqual(existing.payload, expected.payload) ||
    existing.requestedBy !== expected.requestedBy ||
    (existing.spaceId ?? null) !== (expected.spaceId ?? null) ||
    (existing.basedOnItemId ?? null) !== (expected.basedOnItemId ?? null) ||
    (!existing.tainted && expected.derivedTainted) ||
    existing.status === "rejected" ||
    existing.status === "failed" ||
    existing.status === "expired"
  ) {
    throw new B4WorkError(
      "CONFLICT",
      `Idempotency key "${expected.idempotencyKey}" already used for a different or closed proposal`,
    );
  }
}

function buildPendingProposal(
  ctx: CoreContext,
  input: CreateProposalInput,
  options: MutationOptions = {},
): Proposal {
  const spaceId = input.spaceId ?? null;
  if (spaceId !== null && !ctx.getSpace(spaceId)) {
    throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
  }

  const basedOnItemId = input.basedOnItemId ?? null;
  if (basedOnItemId !== null) {
    const sourceItem = ctx.getItem(basedOnItemId);
    if (!sourceItem) {
      throw new B4WorkError("NOT_FOUND", `Item not found: ${basedOnItemId}`);
    }
    if (options.actor?.type === "agent") {
      ctx.assertAgentsAllowedForAgent(sourceItem.spaceId);
    }
  }

  const now = ctx.nowIso();
  const requestedBy = input.requestedBy ?? options.actor?.id ?? "agent";
  const payload = input.payload ?? {};
  const derivedTainted = computeDerivedTaint(ctx, input);
  if (derivedTainted && proposalSetsSpaceInstructions(input.commandId, payload)) {
    throw new B4WorkError(
      "VALIDATION",
      "Space instructions for agents can't be proposed from outside text.",
    );
  }

  return {
    id: randomUUID(),
    spaceId,
    threadId: input.threadId ?? options.threadId ?? null,
    kind: input.kind ?? "command",
    commandId: input.commandId,
    title: input.title,
    payload,
    status: "pending",
    requestedBy,
    resolvedBy: null,
    idempotencyKey: input.idempotencyKey ?? null,
    tainted: derivedTainted,
    basedOnItemId,
    result: null,
    error: null,
    createdAt: now,
    resolvedAt: null,
  };
}

export function createProposal(
  ctx: CoreContext,
  input: CreateProposalInput,
  options: MutationOptions = {},
): Proposal {
  return ctx.conn.transaction(() => {
    const resolvedSpaceId = input.spaceId ?? null;
    ctx.assertModuleEnabled("agents", resolvedSpaceId);

    const payload = input.payload ?? {};
    const basedOnItemId = input.basedOnItemId ?? null;
    const requestedBy = input.requestedBy ?? options.actor?.id ?? "agent";
    const derivedTainted = computeDerivedTaint(ctx, input);

    if (input.idempotencyKey) {
      const dup = ctx.conn.db
        .prepare("SELECT * FROM proposals WHERE idempotency_key = ?")
        .get(input.idempotencyKey) as unknown as ProposalRow | undefined;
      if (dup) {
        const existing = mapProposalRow(dup);
        assertIdempotencyReplayMatches(existing, {
          idempotencyKey: input.idempotencyKey,
          commandId: input.commandId,
          payload,
          requestedBy,
          spaceId: resolvedSpaceId,
          basedOnItemId,
          derivedTainted,
        });
        if (options.actor?.type === "agent") {
          for (const sid of resolveProposalSpaceIds(ctx, existing)) {
            ctx.assertAgentsAllowedForAgent(sid);
          }
        }
        return existing;
      }
    }

    const proposal = buildPendingProposal(ctx, input, options);

    ctx.conn.db
      .prepare(
        `INSERT INTO proposals
          (id, space_id, thread_id, kind, command_id, title, payload_json, status,
           requested_by, resolved_by, idempotency_key, tainted, based_on_item_id, result_json, error,
           created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, ?, ?, ?, NULL, NULL, ?, NULL)`,
      )
      .run(
        proposal.id,
        proposal.spaceId,
        proposal.threadId,
        proposal.kind,
        proposal.commandId,
        proposal.title,
        JSON.stringify(proposal.payload),
        proposal.requestedBy,
        proposal.idempotencyKey,
        proposal.tainted ? 1 : 0,
        proposal.basedOnItemId ?? null,
        proposal.createdAt,
      );

    ctx.recordEvent({
      options: { ...options, actor: options.actor ?? { type: "agent", id: proposal.requestedBy } },
      action: "proposal.created",
      entityType: "proposal",
      entityId: proposal.id,
      summary: `Requested "${proposal.title}"`,
      patchBefore: null,
      patchAfter: {
        commandId: proposal.commandId,
        status: "pending",
        tainted: proposal.tainted,
        ...(proposal.basedOnItemId ? { basedOnItemId: proposal.basedOnItemId } : {}),
      },
    });

    return proposal;
  });
}

/** The same request again, such as after an agent's restart. One answer is enough for both. */
function findWaitingRequest(
  ctx: CoreContext,
  input: CreateProposalInput,
  options: MutationOptions,
  derivedTainted: boolean,
): Proposal | null {
  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM proposals
       WHERE status = 'pending' AND command_id = ? AND requested_by = ? AND space_id IS ?`,
    )
    .all(
      input.commandId,
      input.requestedBy ?? options.actor?.id ?? "agent",
      input.spaceId ?? null,
    ) as unknown as ProposalRow[];
  const wantedBasedOn = input.basedOnItemId ?? null;
  const same = rows.map(mapProposalRow).find(
    ({ payload, basedOnItemId, tainted }) =>
      deepEqual(payload, input.payload ?? {}) &&
      (basedOnItemId ?? null) === wantedBasedOn &&
      // Now it is known to come from outside, which the user has to see
      (tainted || !derivedTainted),
  );
  return same ?? null;
}

export interface SubmitProposalOptions extends MutationOptions {
  /**
   * Tries the command inside a rolled-back SQLite savepoint before queueing a new proposal so
   * broken requests fail immediately with the exact same message as approval (#18). Defaults to true.
   */
  prevalidate?: boolean;
}

export interface SubmitProposalResult {
  proposal: Proposal;
  autoApproved: boolean;
  standingOrderId: string | null;
  batchId: string | null;
  executionResult?: unknown;
}

/**
 * Validates that a new proposal can execute right now (via rolled-back dry-run), queues it, and
 * if it is non-tainted and matches an enabled human-authored Standing Order within its rolling
 * hourly rate cap, immediately executes it under an undoable agent `batchId`.
 * If rate-limited or unmatched, cleanly leaves the proposal `pending` for human approval.
 */
export function submitProposal(
  ctx: CoreContext,
  input: CreateProposalInput,
  executor: (proposal: Proposal, execOptions: MutationOptions) => unknown,
  options: SubmitProposalOptions = {},
): SubmitProposalResult {
  return ctx.conn.transaction(() => {
    const resolvedSpaceId = input.spaceId ?? null;
    ctx.assertModuleEnabled("agents", resolvedSpaceId);

    const payload = input.payload ?? {};
    const basedOnItemId = input.basedOnItemId ?? null;
    const requestedBy = input.requestedBy ?? options.actor?.id ?? "agent";
    const derivedTainted = computeDerivedTaint(ctx, input);

    // Handle idempotency replay FIRST so duplicates never double-execute or consume rate budget!
    if (input.idempotencyKey) {
      const dup = ctx.conn.db
        .prepare("SELECT * FROM proposals WHERE idempotency_key = ?")
        .get(input.idempotencyKey) as unknown as ProposalRow | undefined;
      if (dup) {
        const existing = mapProposalRow(dup);
        assertIdempotencyReplayMatches(existing, {
          idempotencyKey: input.idempotencyKey,
          commandId: input.commandId,
          payload,
          requestedBy,
          spaceId: resolvedSpaceId,
          basedOnItemId,
          derivedTainted,
        });
        if (options.actor?.type === "agent") {
          for (const sid of resolveProposalSpaceIds(ctx, existing)) {
            ctx.assertAgentsAllowedForAgent(sid);
          }
        }
        const standingOrderId = existing.resolvedBy?.startsWith("standing_order:")
          ? existing.resolvedBy.slice("standing_order:".length)
          : null;
        const wasAutoApproved = Boolean(standingOrderId && existing.status === "executed");
        let existingBatchId: string | null = null;
        if (wasAutoApproved) {
          const evRow = ctx.conn.db
            .prepare(
              `SELECT batch_id FROM event_log
               WHERE entity_type = 'proposal' AND entity_id = ? AND action = 'proposal.executed'
               ORDER BY seq DESC LIMIT 1`,
            )
            .get(existing.id) as { batch_id: string | null } | undefined;
          existingBatchId = evRow?.batch_id ?? null;
        }
        return {
          proposal: existing,
          autoApproved: wasAutoApproved,
          standingOrderId,
          batchId: existingBatchId,
        };
      }
    }

    const { prevalidate = true, ...mutationOptions } = options;

    const candidate = buildPendingProposal(ctx, input, mutationOptions);
    const preMatchedOrder = findMatchingStandingOrder(ctx, candidate);
    const willAutoApprove = Boolean(
      preMatchedOrder && isStandingOrderWithinHourlyLimit(ctx, preMatchedOrder, ctx.nowIso()),
    );

    if (prevalidate) {
      const dryRunExecOptions: MutationOptions = {
        actor: { type: "agent", id: candidate.requestedBy },
        batchId: randomUUID(),
        threadId: candidate.threadId,
        ...(willAutoApprove ? {} : { humanApproved: true }),
        itemEffects: createItemUpdateEffects(),
      };
      // Run the real command against the live database inside a rolled-back savepoint so any
      // precondition error (bad cycle dates, duplicate label/field, invalid status, etc.) fails
      // immediately with the exact same message as approval while changing nothing (#18).
      ctx.conn.dryRun(() => {
        executor(candidate, dryRunExecOptions);
      });
    }

    if (!input.idempotencyKey && !willAutoApprove) {
      const waiting = findWaitingRequest(ctx, input, mutationOptions, candidate.tainted);
      if (waiting) {
        return { proposal: waiting, autoApproved: false, standingOrderId: null, batchId: null };
      }
    }

    // Create proposal without attaching options.batchId to proposal.created so pending proposals
    // don't produce empty 0-undoable batches
    const proposal = createProposal(ctx, input, { ...mutationOptions, batchId: null });

    const matchedOrder = findMatchingStandingOrder(ctx, proposal);
    if (!matchedOrder) {
      return { proposal, autoApproved: false, standingOrderId: null, batchId: null };
    }

    if (!isStandingOrderWithinHourlyLimit(ctx, matchedOrder, ctx.nowIso())) {
      // Graceful fallback: stay pending for manual approval without falling through to a looser rule
      return { proposal, autoApproved: false, standingOrderId: null, batchId: null };
    }

    // Always allocate a fresh isolated batchId for Standing Order auto-approvals so an agent
    // can never mix its auto-run into a human batch via X-B4Work-Batch-Id!
    const batchId = randomUUID();
    const resolvedBy = `standing_order:${matchedOrder.id}`;
    const execOptions: MutationOptions = {
      actor: { type: "agent", id: proposal.requestedBy },
      batchId,
      threadId: proposal.threadId,
    };

    try {
      let executionResult: unknown;
      const updated = ctx.conn.transaction(() => {
        executionResult = executor(proposal, execOptions);
        const result = executionResult;
        const now = ctx.nowIso();
        const resultObj =
          result && typeof result === "object"
            ? (result as Record<string, unknown>)
            : { value: result ?? null };

        const updateRes = ctx.conn.db
          .prepare(
            `UPDATE proposals
             SET status = 'executed', resolved_by = ?, result_json = ?, error = NULL, resolved_at = ?
             WHERE id = ? AND status = 'pending'`,
          )
          .run(resolvedBy, JSON.stringify(resultObj), now, proposal.id);
        if (updateRes.changes !== 1) {
          throw new B4WorkError(
            "CONFLICT",
            `"${proposal.title}" is no longer waiting for approval.`,
          );
        }

        ctx.recordEvent({
          options: {
            actor: { type: "system", id: resolvedBy },
            batchId,
            threadId: proposal.threadId,
          },
          action: "proposal.executed",
          entityType: "proposal",
          entityId: proposal.id,
          summary: `Approved "${proposal.title}" without asking ("${matchedOrder.name}")`,
          patchBefore: { status: "pending" },
          patchAfter: {
            status: "executed",
            batchId,
            standingOrderId: matchedOrder.id,
            standingOrderName: matchedOrder.name,
          },
        });

        const reloaded = getProposal(ctx, proposal.id);
        if (!reloaded) throw new B4WorkError("NOT_FOUND", `Proposal not found: ${proposal.id}`);
        return reloaded;
      });

      return {
        proposal: updated,
        autoApproved: true,
        standingOrderId: matchedOrder.id,
        batchId,
        executionResult,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const now = ctx.nowIso();
      const failRes = ctx.conn.db
        .prepare(
          `UPDATE proposals
           SET status = 'failed', resolved_by = ?, error = ?, resolved_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(resolvedBy, message, now, proposal.id);

      if (failRes.changes === 1) {
        ctx.recordEvent({
          options: {
            actor: { type: "system", id: resolvedBy },
            batchId: null,
            threadId: proposal.threadId,
          },
          action: "proposal.failed",
          entityType: "proposal",
          entityId: proposal.id,
          summary: `Approved "${proposal.title}" without asking, but it failed: ${message}`,
          patchBefore: { status: "pending" },
          patchAfter: { status: "failed", error: message, standingOrderId: matchedOrder.id },
        });
      }

      const failed = getProposal(ctx, proposal.id);
      if (!failed) throw err;
      return {
        proposal: failed,
        autoApproved: false,
        standingOrderId: matchedOrder.id,
        batchId: null,
      };
    }
  });
}

export interface ApproveProposalOptions extends MutationOptions {
  /** User edits made on an editable `items.create_plan` approval card before approving. */
  planEdits?: readonly PlanItemEdit[];
}

function countPlanTotal(items: CreateItemsPlanInput["items"]): number {
  let total = 0;
  for (const item of items) {
    total += 1 + (item.subtasks?.length ?? 0);
  }
  return total;
}

function applyPlanApprovalEdits(
  rawPayload: Record<string, unknown>,
  rawEdits: readonly PlanItemEdit[] | undefined,
): {
  effectivePayload: Record<string, unknown>;
  changesNote: string | null;
  addedCount: number;
  proposedCount: number;
} {
  const original = CreateItemsPlanInputSchema.parse(rawPayload);
  const proposedCount = countPlanTotal(original.items);
  if (!rawEdits || rawEdits.length === 0) {
    return {
      effectivePayload: rawPayload,
      changesNote: null,
      addedCount: proposedCount,
      proposedCount,
    };
  }

  const editByKey = new Map<string, PlanItemEdit>();
  for (const rawEdit of rawEdits) {
    const parsed = PlanItemEditSchema.parse(rawEdit);
    editByKey.set(parsed.key, parsed);
  }

  const keptItems: CreateItemsPlanInput["items"] = [];
  const keptKeys = new Set<string>();

  const preservePlanTime = <T extends { scheduledFor?: string | null; startTime?: string | null }>(
    entry: T,
    editedScheduledFor: string | null | undefined,
  ): Partial<Pick<T, "scheduledFor" | "startTime">> => {
    if (editedScheduledFor === undefined) return {};
    if (editedScheduledFor === null) {
      return { scheduledFor: null, startTime: null };
    }
    const origTime =
      entry.startTime !== undefined
        ? entry.startTime
        : typeof entry.scheduledFor === "string"
          ? (parseScheduledForInput(entry.scheduledFor)?.startTime ?? undefined)
          : undefined;
    return {
      scheduledFor: editedScheduledFor,
      ...(origTime !== undefined ? { startTime: origTime } : {}),
    };
  };

  for (const item of original.items) {
    const edit = editByKey.get(item.key);
    if (edit?.included === false) continue;
    const keptSubtasks = (item.subtasks ?? []).flatMap((sub) => {
      const subEdit = editByKey.get(sub.key);
      if (subEdit?.included === false) return [];
      keptKeys.add(sub.key);
      return [
        {
          ...sub,
          ...(subEdit?.title !== undefined ? { title: subEdit.title } : {}),
          ...preservePlanTime(sub, subEdit?.scheduledFor),
        },
      ];
    });
    keptKeys.add(item.key);
    keptItems.push({
      ...item,
      ...(edit?.title !== undefined ? { title: edit.title } : {}),
      ...preservePlanTime(item, edit?.scheduledFor),
      ...(item.subtasks !== undefined ? { subtasks: keptSubtasks } : {}),
    });
  }

  if (keptItems.length === 0) {
    throw new B4WorkError("VALIDATION", "Choose at least one item to add, or reject the request.");
  }

  // Drop blockedByKeys pointing to omitted items so remaining steps execute cleanly
  const cleanedItems = keptItems.map((item) => ({
    ...item,
    ...(item.blockedByKeys
      ? { blockedByKeys: item.blockedByKeys.filter((k) => keptKeys.has(k)) }
      : {}),
    ...(item.subtasks
      ? {
          subtasks: item.subtasks.map((sub) => ({
            ...sub,
            ...(sub.blockedByKeys
              ? { blockedByKeys: sub.blockedByKeys.filter((k) => keptKeys.has(k)) }
              : {}),
          })),
        }
      : {}),
  }));

  const planDateKey = (value: string | null | undefined): string | null =>
    typeof value === "string" ? (parseScheduledForInput(value)?.dateKey ?? value) : null;

  const toSnapshots = (items: CreateItemsPlanInput["items"]) =>
    items.map((item) => ({
      key: item.key,
      title: item.title,
      scheduledFor: planDateKey(item.scheduledFor),
      subtasks: (item.subtasks ?? []).map((sub) => ({
        key: sub.key,
        title: sub.title,
        scheduledFor: planDateKey(sub.scheduledFor),
      })),
    }));

  const addedCount = countPlanTotal(cleanedItems);
  const changesNote = formatPlanApprovalChangesNote(
    toSnapshots(original.items),
    toSnapshots(cleanedItems),
  );

  return {
    effectivePayload: { items: cleanedItems },
    changesNote,
    addedCount,
    proposedCount,
  };
}

export function approveProposal(
  ctx: CoreContext,
  id: string,
  executor: (proposal: Proposal, execOptions: MutationOptions) => unknown,
  options: ApproveProposalOptions = {},
): {
  proposal: Proposal;
  result: unknown;
  batchId: string | null;
  endedRepeat?: boolean;
  endedRepeatCount?: number;
  lastOccurrence?: boolean;
  changesNote?: string;
  addedCount?: number;
  proposedCount?: number;
} {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError(
      "FORBIDDEN",
      "Only a human user may approve proposals (agents cannot self-approve)",
    );
  }

  return ctx.conn.transaction(() => {
    const existing = getProposal(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Proposal not found: ${id}`);
    }
    if (existing.status !== "pending") {
      throw new B4WorkError("CONFLICT", `"${existing.title}" is no longer waiting for approval.`);
    }

    if (
      options.planEdits &&
      options.planEdits.length > 0 &&
      existing.commandId !== "items.create_plan"
    ) {
      throw new B4WorkError("VALIDATION", "Plan edits only apply to multi-step plan requests.");
    }

    const planApproval =
      existing.commandId === "items.create_plan"
        ? applyPlanApprovalEdits(existing.payload, options.planEdits)
        : null;
    const proposalToRun = planApproval
      ? { ...existing, payload: planApproval.effectivePayload }
      : existing;

    for (const sid of resolveProposalSpaceIds(ctx, proposalToRun)) {
      ctx.assertAgentsAllowedForAgent(sid);
    }

    const batchId = options.batchId ?? randomUUID();
    const resolvedBy = options.actor?.id ?? "local";
    const itemEffects = createItemUpdateEffects();
    const execOptions: MutationOptions = {
      actor: { type: "agent", id: existing.requestedBy },
      batchId,
      threadId: existing.threadId,
      humanApproved: true,
      itemEffects,
    };

    let statusGuardConflict = false;
    try {
      return ctx.conn.transaction(() => {
        const result = executor(proposalToRun, execOptions);
        const now = ctx.nowIso();
        const baseResultObj =
          result && typeof result === "object"
            ? (result as Record<string, unknown>)
            : { value: result ?? null };
        const resultObj: Record<string, unknown> = planApproval
          ? {
              ...baseResultObj,
              addedCount: planApproval.addedCount,
              proposedCount: planApproval.proposedCount,
              ...(planApproval.changesNote ? { changesNote: planApproval.changesNote } : {}),
            }
          : baseResultObj;

        const updateRes = ctx.conn.db
          .prepare(
            `UPDATE proposals
             SET status = 'executed', resolved_by = ?, result_json = ?, error = NULL, resolved_at = ?
             WHERE id = ? AND status = 'pending'`,
          )
          .run(resolvedBy, JSON.stringify(resultObj), now, id);
        if (updateRes.changes !== 1) {
          statusGuardConflict = true;
          throw new B4WorkError(
            "CONFLICT",
            `"${existing.title}" is no longer waiting for approval.`,
          );
        }

        const summarySuffix = planApproval?.changesNote
          ? ` (${planApproval.addedCount} of ${planApproval.proposedCount} items)`
          : "";
        ctx.recordEvent({
          options: { ...options, batchId },
          action: "proposal.executed",
          entityType: "proposal",
          entityId: id,
          summary: `Approved "${existing.title}"${summarySuffix}`,
          patchBefore: { status: "pending" },
          patchAfter: {
            status: "executed",
            batchId,
            ...(planApproval?.changesNote ? { changesNote: planApproval.changesNote } : {}),
          },
        });

        const updated = getProposal(ctx, id);
        if (!updated) throw new B4WorkError("NOT_FOUND", `Proposal not found: ${id}`);
        const resultEndedRepeatCount =
          typeof resultObj.endedRepeatCount === "number" ? resultObj.endedRepeatCount : 0;
        const endedRepeatCount = Math.max(
          itemEffects.endedRepeatCount ?? 0,
          resultEndedRepeatCount,
        );
        const endedRepeat = Boolean(itemEffects.endedRepeat);
        const lastOccurrence = Boolean(itemEffects.lastOccurrence);
        return {
          proposal: updated,
          result,
          batchId,
          ...(endedRepeat ? { endedRepeat: true } : {}),
          ...(endedRepeatCount > 0 ? { endedRepeatCount } : {}),
          ...(lastOccurrence ? { lastOccurrence: true } : {}),
          ...(planApproval?.changesNote ? { changesNote: planApproval.changesNote } : {}),
          ...(planApproval ? { addedCount: planApproval.addedCount } : {}),
          ...(planApproval ? { proposedCount: planApproval.proposedCount } : {}),
        };
      });
    } catch (err) {
      if (statusGuardConflict) {
        throw err;
      }
      const message = formatProposalFailureMessage(err);
      const now = ctx.nowIso();
      const failRes = ctx.conn.db
        .prepare(
          `UPDATE proposals
           SET status = 'failed', resolved_by = ?, error = ?, resolved_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(resolvedBy, message, now, id);
      if (failRes.changes !== 1) {
        throw new B4WorkError("CONFLICT", `"${existing.title}" is no longer waiting for approval.`);
      }

      ctx.recordEvent({
        options: { ...options, batchId: null },
        action: "proposal.failed",
        entityType: "proposal",
        entityId: id,
        summary: `Approved "${existing.title}", but it failed: ${message}`,
        patchBefore: { status: "pending" },
        patchAfter: { status: "failed", error: message },
      });

      const failed = getProposal(ctx, id);
      if (!failed) throw err;
      return { proposal: failed, result: null, batchId: null };
    }
  });
}

export function rejectProposal(
  ctx: CoreContext,
  id: string,
  reason?: string,
  options: MutationOptions = {},
): Proposal {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may reject proposals");
  }
  return ctx.conn.transaction(() => {
    const existing = getProposal(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Proposal not found: ${id}`);
    }
    ctx.assertModuleEnabled("agents", existing.spaceId);
    if (existing.status !== "pending") {
      throw new B4WorkError(
        "CONFLICT",
        `Proposal "${existing.title}" is already ${existing.status}`,
      );
    }

    const now = ctx.nowIso();
    const resolvedBy = options.actor?.id ?? "local";
    const updateRes = ctx.conn.db
      .prepare(
        `UPDATE proposals
         SET status = 'rejected', resolved_by = ?, error = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(resolvedBy, reason ?? null, now, id);
    if (updateRes.changes !== 1) {
      throw new B4WorkError(
        "CONFLICT",
        `Proposal "${existing.title}" is no longer waiting for approval`,
      );
    }

    ctx.recordEvent({
      options,
      action: "proposal.rejected",
      entityType: "proposal",
      entityId: id,
      summary: `Rejected "${existing.title}"`,
      patchBefore: { status: "pending" },
      patchAfter: { status: "rejected", reason: reason ?? null },
    });

    const updated = getProposal(ctx, id);
    if (!updated) throw new B4WorkError("NOT_FOUND", `Proposal not found: ${id}`);
    return updated;
  });
}

// ---------------------------------------------------------------------------
// Proposal Before -> After Diff Previews (read-only, pending proposals only)
// ---------------------------------------------------------------------------

function getStringProp(obj: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return null;
}

/** The target's current name, or null once it is gone. Only something new is named by its payload. */
function targetTitle(
  id: string | null,
  current: string | null | undefined,
  payload: Record<string, unknown>,
  key: "title" | "name" | "label" = "title",
): string | null {
  return id ? (current ?? null) : getStringProp(payload, key);
}

function formatProposalFailureMessage(err: unknown): string {
  if (
    err instanceof B4WorkError &&
    err.code === "CONFLICT" &&
    err.details?.reason === "version_conflict" &&
    typeof err.details.title === "string"
  ) {
    return `${err.details.title} has changed in the meantime, so nothing was changed. The agent has to ask again.`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Text that goes below what a page or item notes already have. */
function pushAppendedText(
  fields: FieldChange[],
  added: string,
  field: "contentMd" | "description" = "contentMd",
): void {
  const after = clipText(added, LONG_TEXT_CLIP) || "Nothing";
  fields.push({ field, label: "Adds", before: null, after });
}

export interface ComputeProposalDiffsOptions {
  /** Include full before/after text diffs for human approval cards (omitted for agent responses). */
  includeTextDiffs?: boolean;
  /** Restricts entity, label, link, custom-field, subtask, and Space lookups to the agent's allowed Spaces. */
  agentSpaceScope?: AgentSpaceScope;
}

function scopedNameLookup(ctx: CoreContext, scope?: AgentSpaceScope): NameOf {
  if (!scope) return nameLookup(ctx);
  const cache = new Map<string, string>();
  return (kind, id) => {
    const cacheKey = `${kind}:${id}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) return cached;
    let resolved = GONE;
    if (kind === "space") {
      if (isSpaceInAgentScope(id, scope)) {
        const row = ctx.conn.db
          .prepare("SELECT name FROM spaces WHERE id = ? AND deleted_at IS NULL")
          .get(id) as { name: string } | undefined;
        resolved = row?.name ?? GONE;
      }
    } else if (kind === "list") {
      const row = ctx.conn.db
        .prepare("SELECT name, space_id FROM lists WHERE id = ? AND deleted_at IS NULL")
        .get(id) as { name: string; space_id: string | null } | undefined;
      if (row && isSpaceInAgentScope(row.space_id, scope)) resolved = row.name;
    } else if (kind === "status") {
      const row = ctx.conn.db.prepare("SELECT name, space_id FROM statuses WHERE id = ?").get(id) as
        | { name: string; space_id: string | null }
        | undefined;
      if (row && isSpaceInAgentScope(row.space_id, scope)) resolved = row.name;
    } else if (kind === "label") {
      const row = ctx.conn.db
        .prepare("SELECT name, space_id FROM labels WHERE id = ? AND deleted_at IS NULL")
        .get(id) as { name: string; space_id: string | null } | undefined;
      if (row && (row.space_id === null || isSpaceInAgentScope(row.space_id, scope))) {
        resolved = row.name;
      }
    } else if (kind === "cycle") {
      const row = ctx.conn.db
        .prepare("SELECT name, space_id FROM cycles WHERE id = ? AND deleted_at IS NULL")
        .get(id) as { name: string; space_id: string | null } | undefined;
      if (row && isSpaceInAgentScope(row.space_id, scope)) resolved = row.name;
    } else if (kind === "item") {
      const row = ctx.conn.db
        .prepare("SELECT title AS name, space_id FROM items WHERE id = ? AND deleted_at IS NULL")
        .get(id) as { name: string; space_id: string | null } | undefined;
      if (row && isSpaceInAgentScope(row.space_id, scope)) resolved = row.name;
    }
    cache.set(cacheKey, resolved);
    return resolved;
  };
}

function scopedSubtaskStatusLookup(
  ctx: CoreContext,
  base: NameOf,
  scope?: AgentSpaceScope,
): NameOf {
  if (!scope) return subtaskStatusLookup(ctx, base);
  const cache = new Map<string, string>();
  return (kind, id) => {
    if (kind !== "status") return base(kind, id);
    const cached = cache.get(id);
    if (cached !== undefined) return cached;
    const row = ctx.conn.db
      .prepare('SELECT name, "group", space_id FROM statuses WHERE id = ?')
      .get(id) as { name: string; group: StatusGroup; space_id: string | null } | undefined;
    const resolved =
      row && isSpaceInAgentScope(row.space_id, scope)
        ? row.space_id && usesSpaceStatusesForSubtasks(ctx.getSpace(row.space_id))
          ? row.name
          : subtaskStatusName(row.group)
        : GONE;
    cache.set(id, resolved);
    return resolved;
  };
}

function readScopedItem(ctx: CoreContext, id: string, scope?: AgentSpaceScope): Item | null {
  const item = ctx.getItem(id);
  if (!item) return null;
  if (!scope) return item;
  if (!isSpaceInAgentScope(item.spaceId, scope)) return null;

  const visibleBlockedByIds = item.blockedByIds.filter((bid) => {
    const blocker = ctx.getItem(bid);
    return blocker !== null && isSpaceInAgentScope(blocker.spaceId, scope);
  });
  const visibleLabelIds = item.labelIds.filter((lid) => {
    const row = ctx.conn.db
      .prepare("SELECT space_id FROM labels WHERE id = ? AND deleted_at IS NULL")
      .get(lid) as { space_id: string | null } | undefined;
    return row !== undefined && (row.space_id === null || isSpaceInAgentScope(row.space_id, scope));
  });
  let nextMeta = item.meta;
  const rawCycleHistory = item.meta?.cycleHistory;
  if (Array.isArray(rawCycleHistory) && rawCycleHistory.length > 0) {
    const visibleCycles = rawCycleHistory.filter((cid) => {
      if (typeof cid !== "string") return false;
      const cyc = ctx.getCycle(cid);
      return cyc !== null && isSpaceInAgentScope(cyc.spaceId, scope);
    });
    if (visibleCycles.length !== rawCycleHistory.length) {
      nextMeta = { ...item.meta };
      if (visibleCycles.length > 0) {
        nextMeta.cycleHistory = visibleCycles;
      } else {
        delete nextMeta.cycleHistory;
      }
    }
  }
  const parentId =
    item.parentId &&
    (() => {
      const parent = ctx.getItem(item.parentId);
      return parent !== null && isSpaceInAgentScope(parent.spaceId, scope);
    })()
      ? item.parentId
      : null;
  const cycleId =
    item.cycleId &&
    (() => {
      const cyc = ctx.getCycle(item.cycleId);
      return cyc !== null && isSpaceInAgentScope(cyc.spaceId, scope);
    })()
      ? item.cycleId
      : null;

  return {
    ...item,
    parentId,
    cycleId,
    blockedByIds: visibleBlockedByIds,
    labelIds: visibleLabelIds,
    meta: nextMeta,
  };
}

function readScopedPage(ctx: CoreContext, id: string, scope?: AgentSpaceScope): Page | null {
  const page = ctx.getPage(id);
  if (!page) return null;
  if (!scope) return page;
  if (!isSpaceInAgentScope(page.spaceId, scope)) return null;
  const linkedItemId =
    page.linkedItemId &&
    (() => {
      const linked = ctx.getItem(page.linkedItemId);
      return linked !== null && isSpaceInAgentScope(linked.spaceId, scope);
    })()
      ? page.linkedItemId
      : null;
  return linkedItemId === page.linkedItemId ? page : { ...page, linkedItemId };
}

function readScopedSpace(ctx: CoreContext, id: string, scope?: AgentSpaceScope): Space | null {
  if (scope && !isSpaceInAgentScope(id, scope)) return null;
  return ctx.getSpace(id);
}

function exceedsTextDiffCap(text: string): boolean {
  return Buffer.byteLength(text, "utf8") > MAX_PROPOSAL_TEXT_DIFF_BYTES;
}

function countTextLines(text: string): number {
  return text ? text.replaceAll("\r\n", "\n").split("\n").length : 0;
}

function sliceChangedLineWindow(
  before: string,
  after: string,
  contextLines = 3,
): { before: string; after: string } {
  const beforeLines = before.replaceAll("\r\n", "\n").split("\n");
  const afterLines = after.replaceAll("\r\n", "\n").split("\n");
  const minLen = Math.min(beforeLines.length, afterLines.length);
  let prefix = 0;
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const start = Math.max(0, prefix - contextLines);
  const endBefore = Math.min(beforeLines.length, beforeLines.length - suffix + contextLines);
  const endAfter = Math.min(afterLines.length, afterLines.length - suffix + contextLines);
  return {
    before: beforeLines.slice(start, endBefore).join("\n"),
    after: afterLines.slice(start, endAfter).join("\n"),
  };
}

function pushTextDiff(
  textDiffs: ProposalTextDiff[],
  entry: {
    field: string;
    label: string;
    summary: string;
    before: string;
    after: string;
  },
): void {
  const truncated = exceedsTextDiffCap(entry.before) || exceedsTextDiffCap(entry.after);
  textDiffs.push({
    field: entry.field,
    label: entry.label,
    summary: entry.summary,
    before: truncated ? "" : entry.before,
    after: truncated ? "" : entry.after,
    ...(truncated ? { truncated: true } : {}),
  });
}

function recordProposalTextChange(
  fields: FieldChange[],
  textDiffs: ProposalTextDiff[],
  opts: {
    field: "contentMd" | "description";
    before: string;
    after: string;
    appendMode?: boolean;
    compactWindow?: boolean;
    includeTextDiffs: boolean;
    nameOf: NameOf;
  },
): void {
  const { field, before, after, appendMode, compactWindow, includeTextDiffs, nameOf } = opts;
  const label = FIELD_LABELS[field] ?? field;

  if (appendMode) {
    const added = after.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
    pushAppendedText(fields, added, field);
    if (includeTextDiffs && added.replace(/\s+/g, " ").trim().length > LONG_TEXT_CLIP) {
      pushTextDiff(textDiffs, {
        field,
        label: "Adds",
        summary: `${countOf(countTextLines(added), "line")} added`,
        before: "",
        after: added,
      });
    }
    return;
  }

  if (before === after) return;

  if (before.trim().length > 0) {
    const pureAppended = extractPureAppend(before, after);
    if (pureAppended !== null) {
      pushAppendedText(fields, pureAppended, field);
      if (includeTextDiffs && pureAppended.replace(/\s+/g, " ").trim().length > LONG_TEXT_CLIP) {
        pushTextDiff(textDiffs, {
          field,
          label: "Adds",
          summary: `${countOf(countTextLines(pureAppended), "line")} added`,
          before: "",
          after: pureAppended,
        });
      }
      return;
    }

    pushChangedField(fields, field, before, after, nameOf);
    if (includeTextDiffs) {
      const diffInput =
        compactWindow && (exceedsTextDiffCap(before) || exceedsTextDiffCap(after))
          ? sliceChangedLineWindow(before, after)
          : { before, after };
      const lineDiff = computeLineDiff(diffInput.before, diffInput.after);
      const summary = formatLineDiffSummary(lineDiff);
      if (summary) {
        pushTextDiff(textDiffs, {
          field,
          label,
          summary,
          before: diffInput.before,
          after: diffInput.after,
        });
      }
    }
    return;
  }

  pushChangedField(fields, field, before, after, nameOf);
  if (includeTextDiffs && after.replace(/\s+/g, " ").trim().length > LONG_TEXT_CLIP) {
    pushTextDiff(textDiffs, {
      field,
      label,
      summary: `${countOf(countTextLines(after), "line")} added`,
      before: "",
      after,
    });
  }
}

const DIFF_SKIP_META_KEYS = new Set(["id", "itemId", "habitId", "expectedVersion", "position"]);
const HIGH_PRIORITY_DIFF_FIELDS = new Set(["deletedAt", "archivedAt", "completedAt"]);

function stripMetaLinks(meta: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!meta) return {};
  const { links: _omit, ...rest } = meta;
  return rest;
}

function pushMetaLinksDiff(
  fields: FieldChange[],
  beforeMeta: Record<string, unknown> | null,
  afterMeta: unknown,
  nameOf: NameOf,
): void {
  const afterRec =
    afterMeta && typeof afterMeta === "object" && !Array.isArray(afterMeta)
      ? (afterMeta as Record<string, unknown>)
      : null;
  if (beforeMeta === null) {
    if (!afterRec) return;
    const links = readItemLinks(afterRec);
    if (links.length > 0) {
      fields.push({
        field: "meta.links",
        label: links.length === 1 ? "Link" : "Links",
        before: null,
        after: links.map(formatItemLinkDisplay).join(", "),
      });
    }
    const rest = stripMetaLinks(afterRec);
    if (Object.keys(rest).length > 0) {
      const after = formatFieldValue("meta", rest, nameOf);
      if (after)
        fields.push({ field: "meta", label: FIELD_LABELS.meta ?? "Metadata", before: null, after });
    }
    return;
  }

  const beforeLinks = readItemLinks(beforeMeta);
  const afterLinks = afterRec ? readItemLinks(afterRec) : [];
  const beforeByKey = new Map(beforeLinks.map((l) => [normalizeItemLinkKey(l.url), l]));
  const afterByKey = new Map(afterLinks.map((l) => [normalizeItemLinkKey(l.url), l]));
  const added = afterLinks.filter((l) => !beforeByKey.has(normalizeItemLinkKey(l.url)));
  const removed = beforeLinks.filter((l) => !afterByKey.has(normalizeItemLinkKey(l.url)));
  const retitled: Array<{ before: ItemLink; after: ItemLink }> = [];
  for (const link of afterLinks) {
    const prev = beforeByKey.get(normalizeItemLinkKey(link.url));
    if (prev && (prev.title ?? "") !== (link.title ?? "")) {
      retitled.push({ before: prev, after: link });
    }
  }
  if (added.length > 0) {
    fields.push({
      field: "addLinks",
      label: added.length === 1 ? "Link" : "Links",
      before: null,
      after: added.map(formatItemLinkDisplay).join(", "),
    });
  }
  if (removed.length > 0) {
    fields.push({
      field: "removeLinkUrls",
      label: removed.length === 1 ? "Remove link" : "Remove links",
      before: null,
      after: removed.map(formatItemLinkDisplay).join(", "),
    });
  }
  if (retitled.length > 0) {
    fields.push({
      field: "meta.links",
      label: retitled.length === 1 ? "Link" : "Links",
      before: retitled.map((r) => formatItemLinkDisplay(r.before)).join(", "),
      after: retitled.map((r) => formatItemLinkDisplay(r.after)).join(", "),
    });
  }
  const restBefore = stripMetaLinks(beforeMeta);
  const restAfter = stripMetaLinks(afterRec);
  if (!deepEqual(restBefore, restAfter)) {
    pushChangedField(fields, "meta", restBefore, restAfter, nameOf);
  }
}

function pushIncrementalLinksDiff(
  fields: FieldChange[],
  existing: Item | null,
  rawPatch: Record<string, unknown>,
): void {
  const existingLinks = existing ? readItemLinks(existing.meta) : [];
  const existingByKey = new Map(existingLinks.map((l) => [normalizeItemLinkKey(l.url), l]));

  if (rawPatch.clearLinks === true && existingLinks.length > 0) {
    fields.push({
      field: "clearLinks",
      label: existingLinks.length === 1 ? "Link" : "Links",
      before: existingLinks.map(formatItemLinkDisplay).join(", "),
      after: null,
    });
  }

  const addEntries = Array.isArray(rawPatch.addLinks)
    ? rawPatch.addLinks.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const rec = entry as { url?: unknown; title?: unknown };
        if (typeof rec.url !== "string") return [];
        const url = rec.url.trim();
        if (!url) return [];
        const title =
          typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : undefined;
        return [{ url, ...(title ? { title } : {}), key: normalizeItemLinkKey(url) }];
      })
    : [];
  const addKeys = new Set(addEntries.map((e) => e.key));
  const removeKeys = new Set<string>();

  if (Array.isArray(rawPatch.removeLinkUrls) && rawPatch.removeLinkUrls.length > 0) {
    const requested = rawPatch.removeLinkUrls.filter((u): u is string => typeof u === "string");
    const removedDisplay: string[] = [];
    for (const url of requested) {
      const key = normalizeItemLinkKey(url);
      if (removeKeys.has(key)) continue;
      removeKeys.add(key);
      // If addLinks re-adds the exact same URL, let the add/retitle logic below describe the net change.
      if (addKeys.has(key)) continue;
      const match = existingByKey.get(key);
      if (match) {
        removedDisplay.push(formatItemLinkDisplay(match));
      } else if (!existing) {
        removedDisplay.push(url.trim());
      }
    }
    if (removedDisplay.length > 0) {
      fields.push({
        field: "removeLinkUrls",
        label: removedDisplay.length === 1 ? "Remove link" : "Remove links",
        before: null,
        after: removedDisplay.join(", "),
      });
    }
  }

  if (addEntries.length > 0) {
    const added: Array<{ url: string; title?: string }> = [];
    const retitled: Array<{ before: ItemLink; after: { url: string; title?: string } }> = [];
    const seen = new Set<string>();
    for (const entry of addEntries) {
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
      const prev = rawPatch.clearLinks === true ? undefined : existingByKey.get(entry.key);
      if (!prev) {
        added.push({ url: entry.url, ...(entry.title ? { title: entry.title } : {}) });
      } else if (removeKeys.has(entry.key)) {
        if ((entry.title ?? "") !== (prev.title ?? "")) {
          retitled.push({
            before: prev,
            after: { url: prev.url, ...(entry.title ? { title: entry.title } : {}) },
          });
        }
      } else if (entry.title && entry.title !== (prev.title ?? "")) {
        retitled.push({ before: prev, after: { url: prev.url, title: entry.title } });
      }
    }
    if (added.length > 0) {
      fields.push({
        field: "addLinks",
        label: added.length === 1 ? "Link" : "Links",
        before: null,
        after: added.map(formatItemLinkDisplay).join(", "),
      });
    }
    if (retitled.length > 0) {
      fields.push({
        field: "addLinks.title",
        label: retitled.length === 1 ? "Link" : "Links",
        before: retitled.map((r) => formatItemLinkDisplay(r.before)).join(", "),
        after: retitled.map((r) => formatItemLinkDisplay(r.after)).join(", "),
      });
    }
  }
}

function appendUnhandledPayloadFields(
  fields: FieldChange[],
  sourceObj: Record<string, unknown>,
  handledKeys: ReadonlySet<string>,
  nameOf: NameOf,
  existingRec?: Record<string, unknown> | null,
): void {
  for (const [k, v] of Object.entries(sourceObj)) {
    if (v === undefined || handledKeys.has(k) || DIFF_SKIP_META_KEYS.has(k)) continue;
    if (existingRec) {
      pushChangedField(fields, k, existingRec[k], v, nameOf);
    } else if (v !== null && v !== "") {
      const after = formatFieldValue(k, v, nameOf);
      if (after) {
        fields.push({ field: k, label: FIELD_LABELS[k] ?? k, before: null, after });
      }
    }
  }
}

function prioritizeDestructiveDiffFields(fields: FieldChange[]): FieldChange[] {
  if (fields.length <= 1) return fields;
  const high: FieldChange[] = [];
  const rest: FieldChange[] = [];
  for (const f of fields) {
    if (HIGH_PRIORITY_DIFF_FIELDS.has(f.field)) {
      high.push(f);
    } else {
      rest.push(f);
    }
  }
  return high.length > 0 ? [...high, ...rest] : fields;
}

function computeSingleProposalDiff(
  ctx: CoreContext,
  proposal: Proposal,
  nameOf: NameOf,
  includeTextDiffs: boolean,
  agentSpaceScope?: AgentSpaceScope,
): ProposalDiffSummary | null {
  const payload = proposal.payload;
  const cmd = proposal.commandId;
  const fields: FieldChange[] = [];
  const textDiffs: ProposalTextDiff[] = [];
  const fullTexts: ProposalFullText[] = [];
  const subtaskNameOf = scopedSubtaskStatusLookup(ctx, nameOf, agentSpaceScope);
  const getItem = (id: string) => readScopedItem(ctx, id, agentSpaceScope);
  const getPage = (id: string) => readScopedPage(ctx, id, agentSpaceScope);
  const getSpace = (id: string) => readScopedSpace(ctx, id, agentSpaceScope);
  const getList = (id: string) => {
    const list = ctx.getList(id);
    return list && isSpaceInAgentScope(list.spaceId, agentSpaceScope) ? list : null;
  };
  const getCycle = (id: string) => {
    const cyc = ctx.getCycle(id);
    return cyc && isSpaceInAgentScope(cyc.spaceId, agentSpaceScope) ? cyc : null;
  };
  const getScopedStatus = (id: string) => {
    const st = getStatus(ctx, id);
    return st && isSpaceInAgentScope(st.spaceId, agentSpaceScope) ? st : null;
  };
  const getScopedFieldDefinition = (id: string) => {
    const def = getFieldDefinition(ctx, id);
    return def && isSpaceInAgentScope(def.spaceId, agentSpaceScope) ? def : null;
  };
  const pushScopedCustomFields = (
    targetFields: FieldChange[],
    spaceId: string | null,
    current: Record<string, unknown>,
    values: unknown,
  ) => {
    if (agentSpaceScope && (spaceId === null || !isSpaceInAgentScope(spaceId, agentSpaceScope))) {
      return;
    }
    pushCustomFieldChanges(ctx, targetFields, spaceId, current, values, nameOf);
  };

  if (cmd === "items.create_plan") {
    const parsedPlan = CreateItemsPlanInputSchema.safeParse(payload);
    if (!parsedPlan.success) return null;
    const rawItems = parsedPlan.data.items;
    const distinctSpaces = new Set<string | null>();
    let totalItems = 0;

    const planItems: ProposalPlanItem[] = rawItems.map((item) => {
      const resolvedSpaceId =
        item.spaceId !== undefined
          ? item.spaceId
          : item.parentId
            ? (getItem(item.parentId)?.spaceId ?? null)
            : item.listId
              ? (getList(item.listId)?.spaceId ?? null)
              : null;
      distinctSpaces.add(resolvedSpaceId);
      const spaceName = resolvedSpaceId ? nameOf("space", resolvedSpaceId) : null;
      const statusName = item.statusId ? nameOf("status", item.statusId) : null;
      const subtasks: ProposalPlanSubtask[] = (item.subtasks ?? []).map((sub) => {
        totalItems += 1;
        return {
          key: sub.key,
          title: sub.title,
          ...(sub.description?.trim()
            ? { description: clipText(sub.description, LONG_TEXT_CLIP) }
            : {}),
          priority: sub.priority && sub.priority !== "none" ? sub.priority : null,
          scheduledFor:
            typeof sub.scheduledFor === "string"
              ? (parseScheduledForInput(sub.scheduledFor)?.dateKey ?? sub.scheduledFor)
              : null,
          dueOn: sub.dueAt ? sub.dueAt.slice(0, 10) : null,
          blockedByKeys: [...(sub.blockedByKeys ?? [])],
          existingBlockedByTitles: (sub.blockedByIds ?? []).map((bid) => nameOf("item", bid)),
        };
      });
      totalItems += 1;
      return {
        key: item.key,
        title: item.title,
        spaceName,
        statusName,
        ...(item.description?.trim()
          ? { description: clipText(item.description, LONG_TEXT_CLIP) }
          : {}),
        priority: item.priority && item.priority !== "none" ? item.priority : null,
        scheduledFor:
          typeof item.scheduledFor === "string"
            ? (parseScheduledForInput(item.scheduledFor)?.dateKey ?? item.scheduledFor)
            : null,
        dueOn: item.dueAt ? item.dueAt.slice(0, 10) : null,
        blockedByKeys: [...(item.blockedByKeys ?? [])],
        existingBlockedByTitles: (item.blockedByIds ?? []).map((bid) => nameOf("item", bid)),
        subtasks,
      };
    });

    const onlySpaceId = distinctSpaces.size === 1 ? (Array.from(distinctSpaces)[0] ?? null) : null;
    const plan: ProposalPlan = {
      spaceName: onlySpaceId ? nameOf("space", onlySpaceId) : null,
      totalItems,
      items: planItems,
    };

    return {
      entityType: "item",
      entityId: null,
      entityTitle: countOf(totalItems, "item"),
      action: "create",
      fields: [],
      plan,
    };
  }

  if (cmd === "items.create" || cmd === "intake.capture") {
    const title = getStringProp(payload, "title");
    const isSubtask = getStringProp(payload, "parentId") !== null;
    const parsedCreateSchedule =
      typeof payload.scheduledFor === "string"
        ? parseScheduledForInput(payload.scheduledFor)
        : null;
    const createStartTime =
      payload.startTime !== undefined
        ? normalizeStartTime(payload.startTime)
        : (parsedCreateSchedule?.startTime ?? null);
    const reconciledCreate = reconcileScheduleAndWaiting(
      { scheduledFor: null, waitingOn: null },
      {
        scheduledFor:
          parsedCreateSchedule?.dateKey ??
          (typeof payload.scheduledFor === "string" ? payload.scheduledFor : null),
        waitingOn:
          payload.waitingOn === "me" ||
          payload.waitingOn === "agent" ||
          payload.waitingOn === "other" ||
          payload.waitingOn === "date"
            ? payload.waitingOn
            : null,
      },
    );
    const effectivePayload: Record<string, unknown> = {
      ...payload,
      ...(payload.scheduledFor !== undefined
        ? { scheduledFor: reconciledCreate.scheduledFor }
        : {}),
      ...(createStartTime !== null ? { startTime: createStartTime } : {}),
      ...(payload.waitingOn !== undefined ? { waitingOn: reconciledCreate.waitingOn } : {}),
    };
    const knownKeys = [
      "spaceId",
      "type",
      "parentId",
      "priority",
      "scheduledFor",
      "startTime",
      "dueAt",
      "estimatedMinutes",
      "daySlot",
      "waitingOn",
      "waitingNote",
      "statusId",
      "listId",
      "cycleId",
      "labelIds",
      "blockedByIds",
      "repeatRule",
      "completedAt",
      "description",
      "agentRef",
      "externalRef",
      "meta",
    ];
    const handled = new Set<string>(["title", "fields", ...knownKeys]);
    for (const k of knownKeys) {
      const value = effectivePayload[k];
      if (value !== undefined && value !== null && value !== "") {
        if (k === "meta") {
          pushMetaLinksDiff(fields, null, value, nameOf);
          continue;
        }
        const after = formatFieldValue(
          k,
          value,
          isSubtask && k === "statusId" ? subtaskNameOf : nameOf,
        );
        if (
          after &&
          !(k === "priority" && after === "none") &&
          !(k === "type" && after === "task")
        ) {
          fields.push({ field: k, label: FIELD_LABELS[k] ?? k, before: null, after });
        }
      }
    }
    pushScopedCustomFields(fields, getStringProp(payload, "spaceId"), {}, payload.fields);
    appendUnhandledPayloadFields(fields, payload, handled, nameOf);
    return {
      entityType: "item",
      entityId: null,
      entityTitle: title,
      action: "create",
      fields: prioritizeDestructiveDiffFields(fields),
    };
  }

  if (cmd === "items.instantiate_template") {
    const spaceId = getStringProp(payload, "spaceId");
    const space = spaceId ? getSpace(spaceId) : null;
    const template = space
      ? parseSpaceItemTemplates(space.settings).find((t) => t.id === payload.templateId)
      : undefined;
    fields.push({
      field: "templateId",
      label: "Template",
      before: null,
      after: template ? clipText(template.name) : GONE,
    });
    if (template && template.subtasks.length > 0) {
      fields.push({
        field: "subtasks",
        label: "Subtasks",
        before: null,
        after: `${template.subtasks.length} (${clipText(template.subtasks.join(", "))})`,
      });
    }
    if (payload.meta !== undefined && payload.meta !== null) {
      pushMetaLinksDiff(fields, null, payload.meta, nameOf);
    }
    appendUnhandledPayloadFields(fields, payload, new Set(["title", "templateId", "meta"]), nameOf);
    return {
      entityType: "item",
      entityId: null,
      entityTitle: getStringProp(payload, "title") ?? template?.title ?? null,
      action: "create",
      fields,
    };
  }

  if (cmd === "today.welcome_back_clear") {
    const dropsAll = payload.action === "drop_all";
    fields.push(
      dropsAll
        ? { field: "archivedAt", label: "State", before: "Active", after: "Archived" }
        : {
            field: "scheduledFor",
            label: "Scheduled",
            before: "Earlier days",
            after:
              payload.action === "keep_today"
                ? (getStringProp(payload, "dateKey") ?? ctx.todayDateKey())
                : null,
          },
    );
    return {
      entityType: "item",
      entityId: null,
      entityTitle: "Unfinished items from earlier days",
      action: dropsAll ? "archive" : "bulk",
      fields,
    };
  }

  if (cmd === "today.rollover") {
    const id = getStringProp(payload, "id");
    const existing = id ? getItem(id) : null;
    const rolloverAction = typeof payload.action === "string" ? payload.action : null;
    const baseDate = getStringProp(payload, "dateKey") ?? ctx.todayDateKey();
    if (rolloverAction === "drop") {
      fields.push({
        field: "archivedAt",
        label: "State",
        before: existing?.archivedAt ? "Archived" : "Active",
        after: "Archived",
      });
      if (existing?.waitingOn) {
        fields.push({
          field: "waitingOn",
          label: "Waiting on",
          before: formatFieldValue("waitingOn", existing.waitingOn, nameOf),
          after: null,
        });
      }
      return {
        entityType: "item",
        entityId: id,
        entityTitle: existing?.title ?? null,
        action: "archive",
        fields,
      };
    }
    if (rolloverAction === "today" || rolloverAction === "tomorrow") {
      let targetDay = baseDate;
      if (rolloverAction === "tomorrow") {
        const d = new Date(`${baseDate}T12:00:00Z`);
        d.setUTCDate(d.getUTCDate() + 1);
        targetDay = d.toISOString().slice(0, 10);
      }
      const reconciledRollover = reconcileScheduleAndWaiting(
        {
          scheduledFor: existing?.scheduledFor ?? null,
          waitingOn: existing?.waitingOn ?? null,
        },
        { scheduledFor: targetDay },
      );
      pushChangedField(
        fields,
        "scheduledFor",
        existing?.scheduledFor ?? null,
        reconciledRollover.scheduledFor,
        nameOf,
      );
      if (existing) {
        pushChangedField(
          fields,
          "waitingOn",
          existing.waitingOn,
          reconciledRollover.waitingOn,
          nameOf,
        );
      }
    } else if (rolloverAction === "later") {
      pushChangedField(fields, "scheduledFor", existing?.scheduledFor ?? null, null, nameOf);
      if (existing) {
        pushChangedField(
          fields,
          "waitingOn",
          existing.waitingOn,
          waitingOnAfterLater(existing),
          nameOf,
        );
      }
    }
    if (fields.length === 0 && rolloverAction) {
      fields.push({ field: "action", label: "Rollover", before: null, after: rolloverAction });
    }
    const rolloverIsLater =
      rolloverAction === "later" && Boolean(existing && waitingOnAfterLater(existing) === "date");
    return {
      entityType: "item",
      entityId: id,
      entityTitle: existing?.title ?? null,
      action: rolloverIsLater ? "later" : "update",
      fields,
    };
  }

  if (cmd === "items.add_comment") {
    const itemId = getStringProp(payload, "itemId");
    const existing = itemId ? getItem(itemId) : null;
    const kind = getStringProp(payload, "kind") ?? "note";
    const body = getStringProp(payload, "body");
    if (kind !== "note") fields.push({ field: "kind", label: "Kind", before: null, after: kind });
    if (body) {
      fields.push({
        field: "body",
        label: "Comment",
        before: null,
        after: clipText(body, LONG_TEXT_CLIP),
      });
    }
    appendUnhandledPayloadFields(fields, payload, new Set(["kind", "body"]), nameOf);
    return {
      entityType: "item",
      entityId: itemId,
      entityTitle: existing?.title ?? null,
      action: "update",
      fields,
    };
  }

  if (cmd === "agents.start_work") {
    const id = getStringProp(payload, "itemId");
    const existing = id ? getItem(id) : null;
    if (
      existing &&
      typeof payload.expectedVersion === "number" &&
      payload.expectedVersion !== existing.version
    ) {
      return {
        entityType: "item",
        entityId: id,
        entityTitle: existing.title,
        action: "update",
        fields: [],
        stale: true,
      };
    }
    const nextStatusId =
      existing && payload.moveToInProgress !== false
        ? findInProgressTransitionStatusId(ctx, existing.spaceId, existing.statusId)
        : null;
    pushChangedField(fields, "waitingOn", existing?.waitingOn, "agent", nameOf);
    if (nextStatusId) {
      pushChangedField(
        fields,
        "statusId",
        existing?.statusId,
        nextStatusId,
        existing?.parentId ? subtaskNameOf : nameOf,
      );
    }
    if (payload.agentRef !== undefined) {
      pushChangedField(fields, "agentRef", existing?.agentRef, payload.agentRef, nameOf);
    }
    appendUnhandledPayloadFields(
      fields,
      payload,
      new Set(["itemId", "agentRef", "moveToInProgress"]),
      nameOf,
    );
    return {
      entityType: "item",
      entityId: id,
      entityTitle: existing?.title ?? null,
      action: "update",
      fields,
    };
  }

  if (
    cmd === "items.update" ||
    cmd === "fields.set_values" ||
    cmd === "intake.triage" ||
    cmd === "today.schedule_item" ||
    cmd === "agents.ask_human" ||
    cmd === "agents.finish_work"
  ) {
    const id = getStringProp(payload, "id", "itemId");
    const existing = id ? getItem(id) : null;
    if (
      (cmd === "items.update" || cmd === "fields.set_values") &&
      existing &&
      typeof payload.expectedVersion === "number" &&
      payload.expectedVersion !== existing.version
    ) {
      return {
        entityType: "item",
        entityId: id,
        entityTitle: existing.title,
        action: "update",
        fields: [],
        stale: true,
      };
    }
    const rawPatch: Record<string, unknown> =
      cmd === "today.schedule_item"
        ? { scheduledFor: payload.dateKey ?? payload.scheduledFor ?? null }
        : cmd === "agents.ask_human"
          ? {
              // Execution ignores `spaceId` when updating an existing `itemId`!
              ...(!id && payload.spaceId !== undefined ? { spaceId: payload.spaceId } : {}),
              ...(payload.priority !== undefined ? { priority: payload.priority } : {}),
              waitingOn: "me",
              waitingNote: payload.question ?? null,
              ...(payload.agentRef !== undefined ? { agentRef: payload.agentRef } : {}),
              ...(payload.addLinks !== undefined ? { addLinks: payload.addLinks } : {}),
            }
          : cmd === "agents.finish_work"
            ? payload.needsReview === false
              ? {
                  completedAt: "done",
                  waitingOn: null,
                  waitingNote: null,
                  ...(payload.agentRef !== undefined ? { agentRef: payload.agentRef } : {}),
                  ...(payload.addLinks !== undefined ? { addLinks: payload.addLinks } : {}),
                }
              : {
                  waitingOn: "me",
                  waitingNote:
                    typeof payload.summary === "string" ? HANDED_IN + payload.summary : null,
                  ...(payload.agentRef !== undefined ? { agentRef: payload.agentRef } : {}),
                  ...(payload.addLinks !== undefined ? { addLinks: payload.addLinks } : {}),
                }
            : payload;

    let effectivePatch = rawPatch;
    const parsedUpdateSchedule =
      typeof rawPatch.scheduledFor === "string"
        ? parseScheduledForInput(rawPatch.scheduledFor)
        : null;
    const patchStartTime =
      rawPatch.startTime !== undefined
        ? rawPatch.startTime === null
          ? null
          : normalizeStartTime(rawPatch.startTime)
        : parsedUpdateSchedule?.startTime !== undefined && parsedUpdateSchedule.startTime !== null
          ? parsedUpdateSchedule.startTime
          : undefined;
    if (
      rawPatch.scheduledFor !== undefined ||
      rawPatch.waitingOn !== undefined ||
      patchStartTime !== undefined
    ) {
      const normalizedPatchDate =
        rawPatch.scheduledFor === undefined
          ? undefined
          : rawPatch.scheduledFor === null
            ? null
            : (parsedUpdateSchedule?.dateKey ??
              (typeof rawPatch.scheduledFor === "string" ? rawPatch.scheduledFor : null));
      const reconciled = reconcileScheduleAndWaiting(
        {
          scheduledFor: existing?.scheduledFor ?? null,
          waitingOn: existing?.waitingOn ?? null,
        },
        {
          ...(normalizedPatchDate !== undefined ? { scheduledFor: normalizedPatchDate } : {}),
          ...(rawPatch.waitingOn !== undefined
            ? {
                waitingOn:
                  rawPatch.waitingOn === "me" ||
                  rawPatch.waitingOn === "agent" ||
                  rawPatch.waitingOn === "other" ||
                  rawPatch.waitingOn === "date"
                    ? (rawPatch.waitingOn as WaitingOn)
                    : null,
              }
            : {}),
        },
      );
      effectivePatch = {
        ...rawPatch,
        ...(rawPatch.scheduledFor !== undefined ||
        reconciled.scheduledFor !== (existing?.scheduledFor ?? null)
          ? { scheduledFor: reconciled.scheduledFor }
          : {}),
        ...(patchStartTime !== undefined ? { startTime: patchStartTime } : {}),
        ...(rawPatch.daySlot === undefined &&
        patchStartTime !== undefined &&
        patchStartTime !== null &&
        existing?.daySlot !== null &&
        existing !== null
          ? { daySlot: null }
          : {}),
        ...(rawPatch.waitingOn !== undefined ||
        reconciled.waitingOn !== (existing?.waitingOn ?? null)
          ? { waitingOn: reconciled.waitingOn }
          : {}),
      };
    }

    const existingRec = existing ? (existing as unknown as Record<string, unknown>) : null;
    if (
      cmd === "items.update" &&
      typeof payload.find === "string" &&
      typeof payload.replaceWith === "string"
    ) {
      if (existing) {
        const res = applyFindReplace(existing.description, {
          find: payload.find,
          replaceWith: payload.replaceWith,
          everywhere: Boolean(payload.everywhere),
        });
        if (!res.ok) {
          return {
            entityType: "item",
            entityId: id,
            entityTitle: existing.title,
            action: "update",
            fields: [],
            stale: true,
          };
        }
        recordProposalTextChange(fields, textDiffs, {
          field: "description",
          before: existing.description,
          after: res.content,
          compactWindow: true,
          includeTextDiffs,
          nameOf,
        });
      } else {
        fields.push({
          field: "description",
          label: FIELD_LABELS.description ?? "Notes",
          before: clipText(payload.find, LONG_TEXT_CLIP),
          after: clipText(payload.replaceWith, LONG_TEXT_CLIP) || "Nothing",
        });
      }
    }
    const existingLabelSet = new Set(existing?.labelIds ?? []);
    const addLabelSet = new Set(
      Array.isArray(effectivePatch.addLabelIds)
        ? effectivePatch.addLabelIds.filter((lid): lid is string => typeof lid === "string")
        : [],
    );
    for (const [k, v] of Object.entries(effectivePatch)) {
      if (
        v === undefined ||
        k === "id" ||
        k === "itemId" ||
        k === "expectedVersion" ||
        k === "position" ||
        k === "patch" ||
        k === "addLinks" ||
        k === "removeLinkUrls" ||
        k === "clearLinks" ||
        k === "find" ||
        k === "replaceWith" ||
        k === "everywhere"
      ) {
        continue;
      }
      if (k === "fields") {
        const spaceId = getStringProp(effectivePatch, "spaceId") ?? existing?.spaceId ?? null;
        pushScopedCustomFields(fields, spaceId, existing?.fields ?? {}, v);
        continue;
      }
      if (k === "addLabelIds" && Array.isArray(v)) {
        const idsToAdd = Array.from(
          new Set(
            v.filter(
              (lid): lid is string =>
                typeof lid === "string" && (!existing || !existingLabelSet.has(lid)),
            ),
          ),
        );
        if (idsToAdd.length > 0) {
          fields.push({
            field: "addLabelIds",
            label: FIELD_LABELS.addLabelIds ?? "Add labels",
            before: null,
            after: formatFieldValue("addLabelIds", idsToAdd, nameOf),
          });
        }
        continue;
      }
      if (k === "removeLabelIds" && Array.isArray(v)) {
        const idsToRemove = Array.from(
          new Set(
            v.filter(
              (lid): lid is string =>
                typeof lid === "string" &&
                !addLabelSet.has(lid) &&
                (!existing || existingLabelSet.has(lid)),
            ),
          ),
        );
        if (idsToRemove.length > 0) {
          fields.push({
            field: "removeLabelIds",
            label: FIELD_LABELS.removeLabelIds ?? "Remove labels",
            before: null,
            after: formatFieldValue("removeLabelIds", idsToRemove, nameOf),
          });
        }
        continue;
      }
      if (k === "meta") {
        pushMetaLinksDiff(fields, existing?.meta ?? null, v, nameOf);
        continue;
      }
      if (k === "startTime") {
        const beforeTime = readItemStartTime(existing?.meta);
        const afterTime = typeof v === "string" ? normalizeStartTime(v) : null;
        if (beforeTime !== afterTime) {
          fields.push({
            field: "startTime",
            label: FIELD_LABELS.startTime ?? "Time",
            before: beforeTime,
            after: afterTime,
          });
        }
        continue;
      }
      if (k === "description" && existing && typeof v === "string") {
        recordProposalTextChange(fields, textDiffs, {
          field: "description",
          before: existing.description,
          after: v,
          includeTextDiffs,
          nameOf,
        });
        continue;
      }
      const beforeRaw = existingRec ? existingRec[k] : null;
      if (k === "completedAt") {
        const beforeState = existing?.completedAt ? "Done" : existing ? "Open" : null;
        const afterState = v ? "Done" : "Open";
        if (beforeState !== afterState) {
          fields.push({
            field: k,
            label: "State",
            before: beforeState,
            after: afterState,
          });
        }
        continue;
      }
      if (k === "archivedAt") {
        const beforeState = existing?.archivedAt ? "Archived" : existing ? "Active" : null;
        const afterState = v ? "Archived" : "Active";
        if (beforeState !== afterState) {
          fields.push({
            field: k,
            label: "State",
            before: beforeState,
            after: afterState,
          });
        }
        continue;
      }
      if (k === "statusId") {
        const isSubtaskBefore = existing?.parentId !== null && existing !== null;
        const isSubtaskAfter = "parentId" in rawPatch ? rawPatch.parentId != null : isSubtaskBefore;
        if (isSubtaskBefore || isSubtaskAfter) {
          const before = formatFieldValue(
            "statusId",
            beforeRaw,
            isSubtaskBefore ? subtaskNameOf : nameOf,
          );
          const after = formatFieldValue("statusId", v, isSubtaskAfter ? subtaskNameOf : nameOf);
          if (before !== after) {
            fields.push({ field: k, label: FIELD_LABELS[k] ?? k, before, after });
          }
          continue;
        }
      }
      pushChangedField(fields, k, beforeRaw, v, nameOf);
    }

    pushIncrementalLinksDiff(fields, existing, rawPatch);

    if (
      cmd === "agents.finish_work" &&
      payload.needsReview === false &&
      typeof payload.summary === "string"
    ) {
      fields.push({
        field: "summary",
        label: "Summary",
        before: null,
        after: clipText(payload.summary, 64),
      });
    }

    const action =
      cmd === "agents.ask_human" && !id
        ? "create"
        : cmd === "agents.finish_work" && payload.needsReview === false
          ? "complete"
          : classifyItemUpdateAction(ctx, effectivePatch, existing ? [existing] : [], "single");
    return {
      entityType: "item",
      entityId: id,
      entityTitle: targetTitle(id, existing?.title, payload),
      action,
      fields: prioritizeDestructiveDiffFields(fields),
      ...(textDiffs.length > 0 ? { textDiffs } : {}),
    };
  }

  if (cmd === "items.skip_occurrence") {
    const id = getStringProp(payload, "id");
    const existing = id ? getItem(id) : null;
    if (
      existing &&
      typeof payload.expectedVersion === "number" &&
      payload.expectedVersion !== existing.version
    ) {
      return {
        entityType: "item",
        entityId: id,
        entityTitle: existing.title,
        action: "update",
        fields: [],
        stale: true,
      };
    }
    if (existing?.repeatRule) {
      const { dateKey: nextDateKey } = nextOccurrenceForItem(
        { ...existing, repeatRule: existing.repeatRule },
        ctx.todayDateKey(),
        "skip",
      );
      fields.push({
        field: "scheduledFor",
        label: "Scheduled",
        before: existing.scheduledFor ?? "Unscheduled",
        after: nextDateKey ?? "No later date before repeat ends",
      });
    } else {
      fields.push({
        field: "scheduledFor",
        label: "Action",
        before: existing?.scheduledFor ?? null,
        after: "Skip occurrence",
      });
    }
    appendUnhandledPayloadFields(fields, payload, new Set(["id", "expectedVersion"]), nameOf);
    return {
      entityType: "item",
      entityId: id,
      entityTitle: existing?.title ?? null,
      action: "update",
      fields,
    };
  }

  if (cmd === "items.duplicate") {
    const id = getStringProp(payload, "id");
    const existing = id ? getItem(id) : null;
    const title = existing ? (getStringProp(payload, "title") ?? `${existing.title} (copy)`) : null;
    if (existing) {
      fields.push({
        field: "id",
        label: "From",
        before: null,
        after: clipText(existing.title, 48),
      });
    }
    if (payload.includeSubtasks !== undefined) {
      fields.push({
        field: "includeSubtasks",
        label: "Subtasks",
        before: null,
        after: payload.includeSubtasks ? "Copy subtasks" : "Parent only",
      });
    }
    if (payload.scheduledFor !== undefined) {
      fields.push({
        field: "scheduledFor",
        label: "Scheduled",
        before: null,
        after: formatFieldValue("scheduledFor", payload.scheduledFor, nameOf),
      });
    }
    appendUnhandledPayloadFields(
      fields,
      payload,
      new Set(["title", "includeSubtasks", "scheduledFor"]),
      nameOf,
    );
    return {
      entityType: "item",
      entityId: id,
      entityTitle: title,
      action: "create",
      fields,
    };
  }

  if (cmd === "items.complete" || cmd === "items.delete" || cmd === "items.archive") {
    const id = getStringProp(payload, "id", "itemId");
    const existing = id ? getItem(id) : null;
    if (cmd === "items.complete") {
      fields.push({
        field: "completedAt",
        label: "State",
        before: existing?.completedAt ? "Done" : "Open",
        after: "Done",
      });
      return {
        entityType: "item",
        entityId: id,
        entityTitle: existing?.title ?? null,
        action: "complete",
        fields,
      };
    }
    if (cmd === "items.archive") {
      fields.push({
        field: "archivedAt",
        label: "State",
        before: existing?.archivedAt ? "Archived" : "Active",
        after: "Archived",
      });
      return {
        entityType: "item",
        entityId: id,
        entityTitle: existing?.title ?? null,
        action: "archive",
        fields,
      };
    }
    fields.push({
      field: "deletedAt",
      label: "State",
      before: "Active",
      after: "Deleted",
    });
    return {
      entityType: "item",
      entityId: id,
      entityTitle: existing?.title ?? null,
      action: "delete",
      fields,
    };
  }

  if (
    cmd === "items.bulk_update" ||
    cmd === "items.bulk_delete" ||
    cmd === "board.reorder_items" ||
    cmd === "items.reorder_subtasks"
  ) {
    const moves = Array.isArray(payload.moves) ? (payload.moves as Array<{ id?: unknown }>) : [];
    const ids = readPayloadIds(
      cmd === "board.reorder_items" || cmd === "items.reorder_subtasks"
        ? moves.map((move) => move.id)
        : payload.ids,
    );
    const total = ids.length;
    const patch =
      payload.patch && typeof payload.patch === "object" && !Array.isArray(payload.patch)
        ? (payload.patch as Record<string, unknown>)
        : {};
    const targets =
      cmd === "items.bulk_update"
        ? ids.map((id) => getItem(id)).filter((item): item is Item => item !== null)
        : [];
    const allSubtasks = targets.length > 0 && targets.every((item) => item.parentId !== null);
    let effectiveBulkPatch = patch;
    const parsedBulkSchedule =
      typeof patch.scheduledFor === "string" ? parseScheduledForInput(patch.scheduledFor) : null;
    if (
      cmd === "items.bulk_update" &&
      (patch.scheduledFor !== undefined || patch.waitingOn !== undefined)
    ) {
      const swPatch: { scheduledFor?: string | null; waitingOn?: WaitingOn | null } = {
        ...(patch.scheduledFor !== undefined
          ? {
              scheduledFor:
                parsedBulkSchedule?.dateKey ??
                (typeof patch.scheduledFor === "string" ? patch.scheduledFor : null),
            }
          : {}),
        ...(patch.waitingOn !== undefined
          ? {
              waitingOn:
                patch.waitingOn === "me" ||
                patch.waitingOn === "agent" ||
                patch.waitingOn === "other" ||
                patch.waitingOn === "date"
                  ? (patch.waitingOn as WaitingOn)
                  : null,
            }
          : {}),
      };
      const baseReconciled = reconcileScheduleAndWaiting(
        { scheduledFor: null, waitingOn: null },
        swPatch,
      );
      effectiveBulkPatch = {
        ...patch,
        ...(parsedBulkSchedule ? { scheduledFor: parsedBulkSchedule.dateKey } : {}),
        ...(parsedBulkSchedule?.startTime && patch.startTime === undefined
          ? { startTime: parsedBulkSchedule.startTime }
          : {}),
      };
      if (swPatch.scheduledFor !== undefined && swPatch.scheduledFor !== null) {
        if (swPatch.waitingOn === "date") {
          if (targets.some((t) => t.waitingOn === "date")) {
            effectiveBulkPatch.waitingOn = null;
          } else {
            effectiveBulkPatch.waitingOn = undefined;
          }
        } else if (swPatch.waitingOn === undefined && targets.some((t) => t.waitingOn === "date")) {
          effectiveBulkPatch.waitingOn = null;
        }
      } else if (
        baseReconciled.waitingOn === "date" &&
        swPatch.scheduledFor === undefined &&
        targets.some((t) => t.scheduledFor !== null)
      ) {
        effectiveBulkPatch.scheduledFor = null;
      }
    }
    for (const [k, v] of Object.entries(effectiveBulkPatch)) {
      if (v === undefined) continue;
      if (k === "archivedAt") {
        fields.push({
          field: k,
          label: "State",
          before: v ? null : "Archived",
          after: v ? "Archived" : "Active",
        });
        continue;
      }
      if (k === "completedAt") {
        fields.push({
          field: k,
          label: "State",
          before: v ? null : "Done",
          after: v ? "Done" : "Open",
        });
        continue;
      }
      const after = formatFieldValue(
        k,
        v,
        allSubtasks && k === "statusId" ? subtaskNameOf : nameOf,
      );
      fields.push({
        field: k,
        label: FIELD_LABELS[k] ?? k,
        before:
          k === "waitingOn" &&
          v === null &&
          patch.waitingOn === undefined &&
          targets.some((t) => t.waitingOn === "date")
            ? formatFieldValue("waitingOn", "date", nameOf)
            : null,
        after,
      });
    }
    const action =
      cmd === "items.bulk_delete"
        ? "delete"
        : cmd === "items.bulk_update"
          ? classifyItemUpdateAction(ctx, effectiveBulkPatch, targets, "bulk")
          : "bulk";
    return {
      entityType: "item",
      entityId: null,
      entityTitle: countOf(total, "item"),
      action,
      fields: prioritizeDestructiveDiffFields(fields),
    };
  }

  if (cmd === "pages.create" || cmd === "pages.upsert_daily_log") {
    const dateKey = getStringProp(payload, "dateKey");
    const rawSpaceId = typeof payload.spaceId === "string" ? payload.spaceId : null;
    const effectiveDailySpaceId =
      cmd === "pages.upsert_daily_log"
        ? (rawSpaceId ?? peekDefaultSpaceId(ctx, "pages"))
        : rawSpaceId;
    const existingLog =
      cmd === "pages.upsert_daily_log" &&
      dateKey &&
      effectiveDailySpaceId !== null &&
      isSpaceInAgentScope(effectiveDailySpaceId, agentSpaceScope)
        ? (ctx.conn.db
            .prepare(
              `SELECT id, title, content_md, version FROM pages
               WHERE kind = 'daily_log' AND space_id = ? AND date_key = ? AND deleted_at IS NULL
               LIMIT 1`,
            )
            .get(effectiveDailySpaceId, dateKey) as
            | { id: string; title: string; content_md: string; version: number }
            | undefined)
        : undefined;

    if (cmd === "pages.upsert_daily_log" && existingLog) {
      if (
        typeof payload.expectedVersion === "number" &&
        payload.expectedVersion !== existingLog.version
      ) {
        return {
          entityType: "page",
          entityId: existingLog.id,
          entityTitle: existingLog.title,
          action: "update",
          fields: [],
          stale: true,
        };
      }
      if (typeof payload.title === "string") {
        pushChangedField(fields, "title", existingLog.title, payload.title, nameOf);
      }
      if (typeof payload.find === "string" && typeof payload.replaceWith === "string") {
        const res = applyFindReplace(existingLog.content_md, {
          find: payload.find,
          replaceWith: payload.replaceWith,
          everywhere: Boolean(payload.everywhere),
        });
        if (!res.ok) {
          return {
            entityType: "page",
            entityId: existingLog.id,
            entityTitle: existingLog.title,
            action: "update",
            fields: [],
            stale: true,
          };
        }
        recordProposalTextChange(fields, textDiffs, {
          field: "contentMd",
          before: existingLog.content_md,
          after: res.content,
          compactWindow: true,
          includeTextDiffs,
          nameOf,
        });
      }
      if (typeof payload.contentMd === "string") {
        recordProposalTextChange(fields, textDiffs, {
          field: "contentMd",
          before: existingLog.content_md,
          after: payload.contentMd,
          appendMode: payload.mode === "append",
          includeTextDiffs,
          nameOf,
        });
      }
      appendUnhandledPayloadFields(
        fields,
        payload,
        new Set([
          "dateKey",
          "spaceId",
          "mode",
          "title",
          "contentMd",
          "find",
          "replaceWith",
          "everywhere",
        ]),
        nameOf,
      );
      return {
        entityType: "page",
        entityId: existingLog.id,
        entityTitle: existingLog.title,
        action: "update",
        fields: prioritizeDestructiveDiffFields(fields),
        ...(textDiffs.length > 0 ? { textDiffs } : {}),
      };
    }

    const title = getStringProp(payload, "title") ?? dateKey;
    if (
      cmd === "pages.upsert_daily_log" &&
      !existingLog &&
      ((typeof payload.expectedVersion === "number" && payload.expectedVersion !== 0) ||
        typeof payload.find === "string")
    ) {
      return {
        entityType: "page",
        entityId: null,
        entityTitle: title,
        action: "update",
        fields: [],
        stale: true,
      };
    }
    const knownPageKeys = ["spaceId", "kind", "dateKey", "mode", "linkedItemId", "contentMd"];
    for (const k of knownPageKeys) {
      if (payload[k] !== undefined && payload[k] !== null && payload[k] !== "") {
        const after = formatFieldValue(k, payload[k], nameOf);
        if (after && !(k === "kind" && after === "doc")) {
          fields.push({ field: k, label: FIELD_LABELS[k] ?? k, before: null, after });
        }
      }
    }
    appendUnhandledPayloadFields(fields, payload, new Set(["title", ...knownPageKeys]), nameOf);
    return {
      entityType: "page",
      entityId: null,
      entityTitle: title,
      action: "create",
      fields: prioritizeDestructiveDiffFields(fields),
    };
  }

  if (cmd === "pages.update" || cmd === "pages.delete") {
    const id = getStringProp(payload, "id");
    const existing = id ? getPage(id) : null;
    if (cmd === "pages.delete") {
      fields.push({ field: "deletedAt", label: "State", before: "Active", after: "Deleted" });
      return {
        entityType: "page",
        entityId: id,
        entityTitle: existing?.title ?? null,
        action: "delete",
        fields,
      };
    }
    if (
      existing &&
      typeof payload.expectedVersion === "number" &&
      payload.expectedVersion !== existing.version
    ) {
      return {
        entityType: "page",
        entityId: id,
        entityTitle: existing.title,
        action: "update",
        fields: [],
        stale: true,
      };
    }
    const existingRec = existing ? (existing as unknown as Record<string, unknown>) : null;
    const handledKeys = new Set<string>([
      "id",
      "expectedVersion",
      "patch",
      "mode",
      "find",
      "replaceWith",
      "everywhere",
      "refactorWikiLinks",
    ]);
    if (typeof payload.find === "string" && typeof payload.replaceWith === "string") {
      if (existing) {
        const res = applyFindReplace(existing.contentMd, {
          find: payload.find,
          replaceWith: payload.replaceWith,
          everywhere: Boolean(payload.everywhere),
        });
        if (!res.ok) {
          return {
            entityType: "page",
            entityId: id,
            entityTitle: existing.title,
            action: "update",
            fields: [],
            stale: true,
          };
        }
        recordProposalTextChange(fields, textDiffs, {
          field: "contentMd",
          before: existing.contentMd,
          after: res.content,
          compactWindow: true,
          includeTextDiffs,
          nameOf,
        });
      } else {
        fields.push({
          field: "contentMd",
          label: FIELD_LABELS.contentMd ?? "Content",
          before: clipText(payload.find, LONG_TEXT_CLIP),
          after: clipText(payload.replaceWith, LONG_TEXT_CLIP) || "Nothing",
        });
      }
    }
    if (typeof payload.contentMd === "string") {
      if (existing) {
        recordProposalTextChange(fields, textDiffs, {
          field: "contentMd",
          before: existing.contentMd,
          after: payload.contentMd,
          appendMode: payload.mode === "append",
          includeTextDiffs,
          nameOf,
        });
      } else if (payload.mode === "append") {
        pushAppendedText(fields, payload.contentMd.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd());
      } else {
        pushChangedField(fields, "contentMd", null, payload.contentMd, nameOf);
      }
      handledKeys.add("contentMd");
    }
    for (const [k, v] of Object.entries(payload)) {
      if (v === undefined || handledKeys.has(k)) continue;
      pushChangedField(fields, k, existingRec ? existingRec[k] : null, v, nameOf);
    }
    return {
      entityType: "page",
      entityId: id,
      entityTitle: existing?.title ?? null,
      action: "update",
      fields: prioritizeDestructiveDiffFields(fields),
      ...(textDiffs.length > 0 ? { textDiffs } : {}),
    };
  }

  if (cmd === "spaces.create" || cmd === "spaces.update" || cmd === "spaces.delete") {
    const id = getStringProp(payload, "id");
    const existing = id ? getSpace(id) : null;
    if (cmd === "spaces.delete") {
      fields.push({ field: "deletedAt", label: "State", before: "Active", after: "Deleted" });
      return {
        entityType: "space",
        entityId: id,
        entityTitle: existing?.name ?? null,
        action: "delete",
        fields,
      };
    }

    if (cmd === "spaces.create") {
      const setupParts: string[] = [];
      const statuses = Array.isArray(payload.statuses)
        ? (payload.statuses as Array<{
            name?: unknown;
            group?: unknown;
            isDefault?: unknown;
          }>)
        : [];
      const customFields = Array.isArray(payload.fields)
        ? (payload.fields as Array<{ label?: unknown; type?: unknown; options?: unknown }>)
        : [];
      const labels = Array.isArray(payload.labels)
        ? (payload.labels as Array<{ name?: unknown }>)
        : [];
      const templates = Array.isArray(payload.templates)
        ? (payload.templates as Array<{
            name?: unknown;
            title?: unknown;
            subtasks?: unknown;
          }>)
        : [];
      const instructions =
        typeof payload.instructions === "string"
          ? payload.instructions.replace(/\r\n?/g, "\n").trim()
          : "";

      if (statuses.length > 0) {
        setupParts.push(countOf(statuses.length, "status", "statuses"));
      }
      if (customFields.length > 0) {
        setupParts.push(countOf(customFields.length, "field"));
      }
      if (labels.length > 0) {
        setupParts.push(countOf(labels.length, "label"));
      }
      if (templates.length === 1) {
        const subCount = Array.isArray(templates[0]?.subtasks) ? templates[0].subtasks.length : 0;
        setupParts.push(
          subCount > 0 ? `a template with ${countOf(subCount, "step")}` : "1 template",
        );
      } else if (templates.length > 1) {
        setupParts.push(countOf(templates.length, "template"));
      }
      if (instructions.length > 0) {
        setupParts.push("instructions for agents");
      }

      const entityScope =
        setupParts.length > 0
          ? `, with ${
              setupParts.length > 1
                ? `${setupParts.slice(0, -1).join(", ")} and ${setupParts[setupParts.length - 1]}`
                : setupParts[0]
            }`
          : undefined;

      if (typeof payload.description === "string" && payload.description.trim()) {
        pushChangedField(fields, "description", null, payload.description, nameOf);
      }
      if (typeof payload.template === "string" && payload.template.trim()) {
        pushChangedField(fields, "template", null, payload.template, nameOf);
      }
      if (statuses.length > 0) {
        const namesList = statuses
          .map((s) => (typeof s.name === "string" ? s.name.trim() : ""))
          .filter(Boolean);
        if (namesList.length > 0) {
          fields.push({
            field: "statuses",
            label: "Statuses",
            before: null,
            after: namesList.join(", "),
          });
        }
      }
      if (customFields.length > 0) {
        const descList = customFields
          .map((f) => {
            const lbl = typeof f.label === "string" ? f.label.trim() : "";
            const typ = typeof f.type === "string" ? f.type : "";
            const opts = Array.isArray(f.options)
              ? f.options.filter((o): o is string => typeof o === "string" && o.trim().length > 0)
              : [];
            if (!lbl) return "";
            if (typ === "select" && opts.length > 0) {
              return `${lbl} (${typ}: ${opts.join(", ")})`;
            }
            return typ ? `${lbl} (${typ})` : lbl;
          })
          .filter(Boolean);
        if (descList.length > 0) {
          fields.push({
            field: "fields",
            label: "Custom fields",
            before: null,
            after: descList.join(", "),
          });
        }
      }
      if (labels.length > 0) {
        const labelNames = labels
          .map((l) => (typeof l.name === "string" ? l.name.trim() : ""))
          .filter(Boolean);
        if (labelNames.length > 0) {
          fields.push({
            field: "labels",
            label: "Labels",
            before: null,
            after: labelNames.join(", "),
          });
        }
      }
      if (templates.length > 0) {
        const tplSummaries = templates
          .map((t) => {
            const nm = typeof t.name === "string" ? t.name.trim() : "";
            const subs = Array.isArray(t.subtasks)
              ? t.subtasks.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
              : [];
            if (!nm) return "";
            return subs.length > 0 ? `${nm} (${countOf(subs.length, "step")})` : nm;
          })
          .filter(Boolean);
        if (tplSummaries.length > 0) {
          fields.push({
            field: "templates",
            label: "Templates",
            before: null,
            after: tplSummaries.join(", "),
          });
        }
        if (includeTextDiffs) {
          for (const t of templates) {
            const nm = typeof t.name === "string" ? t.name.trim() : "";
            const subs = Array.isArray(t.subtasks)
              ? t.subtasks.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
              : [];
            if (nm && subs.length > 0) {
              fullTexts.push({
                field: `templates:${nm}`,
                label: `Template "${nm}" steps`,
                text: subs.map((s, idx) => `${idx + 1}. ${s}`).join("\n"),
              });
            }
          }
        }
      }
      if (instructions.length > 0) {
        fields.push({
          field: "instructions",
          label: "Instructions for agents",
          before: null,
          after: clipText(instructions, LONG_TEXT_CLIP),
        });
        if (includeTextDiffs) {
          fullTexts.push({
            field: "instructions",
            label: "Instructions for agents",
            caption: "Every agent in this Space will follow these instructions.",
            text: instructions,
          });
        }
      }

      const handled = new Set([
        "name",
        "description",
        "template",
        "statuses",
        "fields",
        "labels",
        "templates",
        "instructions",
      ]);
      appendUnhandledPayloadFields(fields, payload, handled, nameOf);

      return {
        entityType: "space",
        entityId: null,
        entityTitle: getStringProp(payload, "name"),
        ...(entityScope ? { entityScope } : {}),
        action: "create",
        fields,
        ...(fullTexts.length > 0 ? { fullTexts } : {}),
      };
    }

    // spaces.update
    if (
      existing &&
      typeof payload.expectedVersion === "number" &&
      payload.expectedVersion !== existing.version
    ) {
      return {
        entityType: "space",
        entityId: id,
        entityTitle: existing.name,
        action: "update",
        fields: [],
        stale: true,
      };
    }
    const existingRec = existing ? (existing as unknown as Record<string, unknown>) : null;
    for (const [k, v] of Object.entries(payload)) {
      if (v === undefined || k === "id" || k === "expectedVersion" || k === "patch") continue;
      if (k === "archivedAt") {
        const before = existing?.archivedAt ? "Archived" : "Active";
        const after = v ? "Archived" : "Active";
        if (before !== after) {
          fields.push({ field: "archivedAt", label: "State", before, after });
        }
        continue;
      }
      if (k === "settings" && v && typeof v === "object" && !Array.isArray(v)) {
        const rec = v as Record<string, unknown>;
        if (Object.hasOwn(rec, "agentInstructions")) {
          const beforeInstr = readSpaceAgentInstructions(existing?.settings) ?? "";
          const afterInstr =
            typeof rec.agentInstructions === "string"
              ? rec.agentInstructions.replace(/\r\n?/g, "\n").trim()
              : "";
          if (beforeInstr !== afterInstr) {
            if (!afterInstr) {
              fields.push({
                field: "agentInstructions",
                label: "Instructions for agents",
                before: clipText(beforeInstr, LONG_TEXT_CLIP),
                after: null,
              });
              if (includeTextDiffs) {
                const lineDiff = computeLineDiff(beforeInstr, "");
                const summary = formatLineDiffSummary(lineDiff) ?? "Cleared";
                pushTextDiff(textDiffs, {
                  field: "agentInstructions",
                  label: "Instructions for agents",
                  summary,
                  before: beforeInstr,
                  after: "",
                });
              }
            } else if (!beforeInstr) {
              fields.push({
                field: "agentInstructions",
                label: "Instructions for agents",
                before: null,
                after: clipText(afterInstr, LONG_TEXT_CLIP),
              });
              if (includeTextDiffs) {
                fullTexts.push({
                  field: "agentInstructions",
                  label: "Instructions for agents",
                  caption: "Every agent in this Space will follow these instructions.",
                  text: afterInstr,
                });
              }
            } else {
              pushChangedField(fields, "agentInstructions", beforeInstr, afterInstr, nameOf);
              if (includeTextDiffs) {
                const lineDiff = computeLineDiff(beforeInstr, afterInstr);
                const summary = formatLineDiffSummary(lineDiff);
                if (summary) {
                  pushTextDiff(textDiffs, {
                    field: "agentInstructions",
                    label: "Instructions for agents",
                    summary,
                    before: beforeInstr,
                    after: afterInstr,
                  });
                }
                fullTexts.push({
                  field: "agentInstructions",
                  label: "Full instructions after this change",
                  caption: "Every agent in this Space will follow these instructions.",
                  text: afterInstr,
                });
              }
            }
          }
        }
        continue;
      }
      const beforeVal = existingRec ? existingRec[k] : null;
      pushChangedField(fields, k, beforeVal, v, nameOf);
    }
    return {
      entityType: "space",
      entityId: id,
      entityTitle: targetTitle(id, existing?.name, payload, "name"),
      action: "update",
      fields,
      ...(textDiffs.length > 0 ? { textDiffs } : {}),
      ...(fullTexts.length > 0 ? { fullTexts } : {}),
    };
  }

  if (cmd.startsWith("statuses.")) {
    const id = getStringProp(payload, "id");
    const existing = id ? getScopedStatus(id) : null;
    const action = cmd.endsWith("delete") ? "delete" : cmd.endsWith("create") ? "create" : "update";
    const statusSpaceId = existing
      ? existing.spaceId
      : typeof payload.spaceId === "string"
        ? payload.spaceId
        : null;
    const entityScope =
      id && !existing
        ? undefined
        : statusSpaceId
          ? `in ${nameOf("space", statusSpaceId)}`
          : undefined;
    if (action === "delete") {
      fields.push({ field: "deletedAt", label: "State", before: "Active", after: "Deleted" });
      return {
        entityType: "status",
        entityId: id,
        entityTitle: existing?.name ?? null,
        ...(entityScope ? { entityScope } : {}),
        action: "delete",
        fields,
      };
    }
    const existingRec: Record<string, unknown> | null = existing
      ? {
          name: existing.name,
          group: existing.group,
          color: existing.color,
          position: existing.position,
          isDefault: existing.isDefault,
        }
      : null;
    for (const k of ["name", "group", "color", "position", "isDefault"]) {
      if (payload[k] === undefined) continue;
      if (action === "create" && k === "name") continue;
      if (action === "create" && k === "isDefault" && !payload[k]) continue;
      if (k === "group") {
        const beforeKind = existingRec
          ? (STATUS_KINDS.find((sk) => sk.group === existingRec.group)?.name ?? null)
          : null;
        const afterKind = STATUS_KINDS.find((sk) => sk.group === payload.group)?.name ?? null;
        if (beforeKind !== afterKind) {
          fields.push({ field: "group", label: "Kind", before: beforeKind, after: afterKind });
        }
        continue;
      }
      pushChangedField(fields, k, existingRec ? existingRec[k] : null, payload[k], nameOf);
    }
    return {
      entityType: "status",
      entityId: id,
      entityTitle: targetTitle(id, existing?.name, payload, "name"),
      ...(entityScope ? { entityScope } : {}),
      action,
      fields,
    };
  }

  if (
    cmd === "spaces.create_item_template" ||
    cmd === "spaces.update_item_template" ||
    cmd === "spaces.delete_item_template"
  ) {
    const spaceId = getStringProp(payload, "spaceId");
    const space = spaceId ? getSpace(spaceId) : null;
    const templateId = getStringProp(payload, "templateId");
    const existingTemplate =
      space && templateId
        ? parseSpaceItemTemplates(space.settings).find((t) => t.id === templateId)
        : undefined;
    const entityScope = spaceId ? `in ${nameOf("space", spaceId)}` : undefined;

    if (cmd === "spaces.delete_item_template") {
      fields.push({ field: "deletedAt", label: "State", before: "Active", after: "Deleted" });
      return {
        entityType: "template",
        entityId: templateId,
        entityTitle: existingTemplate?.name ?? null,
        ...(entityScope ? { entityScope } : {}),
        action: "delete",
        fields,
      };
    }

    const action = cmd === "spaces.create_item_template" ? "create" : "update";
    const existingRec = existingTemplate
      ? (existingTemplate as unknown as Record<string, unknown>)
      : null;
    for (const k of ["title", "priority", "labelIds", "description"]) {
      if (payload[k] === undefined) continue;
      if (action === "create" && k === "priority" && payload[k] === "none") continue;
      if (
        action === "create" &&
        k === "labelIds" &&
        Array.isArray(payload[k]) &&
        payload[k].length === 0
      ) {
        continue;
      }
      if (
        action === "create" &&
        k === "description" &&
        typeof payload[k] === "string" &&
        !payload[k].trim()
      ) {
        continue;
      }
      pushChangedField(fields, k, existingRec ? existingRec[k] : null, payload[k], nameOf);
    }
    if (action === "update" && payload.name !== undefined) {
      pushChangedField(fields, "name", existingRec ? existingRec.name : null, payload.name, nameOf);
    }
    if (Array.isArray(payload.subtasks)) {
      const steps = payload.subtasks.filter(
        (s): s is string => typeof s === "string" && s.trim().length > 0,
      );
      if (steps.length > 0 || action === "update") {
        fields.push({
          field: "subtasks",
          label: "Subtasks",
          before:
            existingTemplate && existingTemplate.subtasks.length > 0
              ? countOf(existingTemplate.subtasks.length, "step")
              : null,
          after:
            steps.length > 0
              ? `${countOf(steps.length, "step")} (${clipText(steps.join(", "), 120)})`
              : "None",
        });
        if (includeTextDiffs && steps.length > 0) {
          fullTexts.push({
            field: "subtasks",
            label: "Steps",
            text: steps.map((s, idx) => `${idx + 1}. ${s}`).join("\n"),
          });
        }
      }
    }

    return {
      entityType: "template",
      entityId: templateId,
      entityTitle:
        action === "create" ? getStringProp(payload, "name") : (existingTemplate?.name ?? null),
      ...(entityScope ? { entityScope } : {}),
      action,
      fields,
      ...(fullTexts.length > 0 ? { fullTexts } : {}),
    };
  }

  if (cmd.startsWith("lists.")) {
    const id = getStringProp(payload, "id");
    const existing = id ? getList(id) : null;
    const action = cmd.endsWith("delete")
      ? "delete"
      : cmd.endsWith("create")
        ? "create"
        : payload.archivedAt !== undefined && payload.archivedAt !== null && !existing?.archivedAt
          ? "archive"
          : payload.archivedAt === null && existing?.archivedAt
            ? "restore"
            : "update";
    const existingRec = existing ? (existing as unknown as Record<string, unknown>) : null;
    const stale =
      existing !== null &&
      typeof payload.expectedVersion === "number" &&
      existing.version !== payload.expectedVersion;
    if (action === "delete") {
      fields.push({ field: "deletedAt", label: "State", before: "Active", after: "Deleted" });
    } else {
      for (const [k, v] of Object.entries(payload)) {
        if (v === undefined || k === "id" || k === "expectedVersion" || k === "patch") continue;
        if (action === "create" && k === "spaceId") continue;
        if (action === "create" && k === "description" && typeof v === "string" && !v.trim()) {
          continue;
        }
        if (k === "archivedAt") {
          const before = existing?.archivedAt ? "Archived" : "Active";
          const after = v ? "Archived" : "Active";
          if (before !== after) {
            fields.push({ field: "archivedAt", label: "State", before, after });
          }
          continue;
        }
        pushChangedField(fields, k, existingRec ? existingRec[k] : null, v, nameOf);
      }
    }
    const listSpaceId = existing
      ? existing.spaceId
      : typeof payload.spaceId === "string"
        ? payload.spaceId
        : null;
    const entityScope = listSpaceId ? `in ${nameOf("space", listSpaceId)}` : undefined;
    return {
      entityType: "list",
      entityId: id,
      entityTitle: targetTitle(id, existing?.name, payload, "name"),
      ...(entityScope ? { entityScope } : {}),
      action,
      fields,
      ...(stale ? { stale: true } : {}),
    };
  }

  if (cmd.startsWith("cycles.")) {
    const id = getStringProp(payload, "id");
    const existing = id ? getCycle(id) : null;
    const action = cmd.endsWith("delete") ? "delete" : cmd.endsWith("create") ? "create" : "update";
    const existingRec = existing ? (existing as unknown as Record<string, unknown>) : null;
    if (action === "delete") {
      fields.push({ field: "deletedAt", label: "State", before: "Active", after: "Deleted" });
    } else if (cmd === "cycles.finish") {
      fields.push({ field: "status", label: "State", before: "Active", after: "Finished" });
    } else {
      for (const [k, v] of Object.entries(payload)) {
        if (v === undefined || k === "id" || k === "expectedVersion" || k === "patch") continue;
        pushChangedField(fields, k, existingRec ? existingRec[k] : null, v, nameOf);
      }
    }
    return {
      entityType: "cycle",
      entityId: id,
      entityTitle: targetTitle(id, existing?.name, payload, "name"),
      action,
      fields,
    };
  }

  if (cmd.startsWith("labels.")) {
    const id = getStringProp(payload, "id");
    const rawLabel = id
      ? (ctx.conn.db
          .prepare(
            "SELECT id, name, color, space_id FROM labels WHERE id = ? AND deleted_at IS NULL",
          )
          .get(id) as
          | { id: string; name: string; color: string; space_id: string | null }
          | undefined)
      : undefined;
    const existing =
      rawLabel &&
      (rawLabel.space_id === null || isSpaceInAgentScope(rawLabel.space_id, agentSpaceScope))
        ? rawLabel
        : undefined;
    const action = cmd.endsWith("delete") ? "delete" : cmd.endsWith("create") ? "create" : "update";
    if (action === "delete") {
      fields.push({ field: "deletedAt", label: "State", before: "Active", after: "Deleted" });
    } else {
      const existingLabelRec: Record<string, unknown> | null = existing
        ? { name: existing.name, color: existing.color, spaceId: existing.space_id }
        : null;
      const handled = new Set<string>(["name", "color", "spaceId"]);
      for (const k of ["name", "color", "spaceId"]) {
        if (payload[k] !== undefined) {
          pushChangedField(
            fields,
            k,
            existingLabelRec ? existingLabelRec[k] : null,
            payload[k],
            nameOf,
          );
        }
      }
      appendUnhandledPayloadFields(fields, payload, handled, nameOf, existingLabelRec);
    }
    const labelSpaceId = existing
      ? existing.space_id
      : typeof payload.spaceId === "string"
        ? payload.spaceId
        : null;
    const entityScope =
      id && !existing
        ? undefined
        : labelSpaceId === null
          ? action === "create"
            ? "for all Spaces"
            : "in all Spaces"
          : `in ${nameOf("space", labelSpaceId)}`;
    return {
      entityType: "label",
      entityId: id,
      entityTitle: targetTitle(id, existing?.name, payload, "name"),
      ...(entityScope ? { entityScope } : {}),
      action,
      fields: prioritizeDestructiveDiffFields(fields),
    };
  }

  if (cmd.startsWith("habits.")) {
    const id = getStringProp(payload, "id", "habitId");
    const rawHabit = id
      ? (ctx.conn.db
          .prepare(
            "SELECT id, title, description, target_per_week, daily_target, unit, breaks_json, color, space_id, archived_at FROM habits WHERE id = ? AND deleted_at IS NULL",
          )
          .get(id) as
          | {
              id: string;
              title: string;
              description: string;
              target_per_week: number;
              daily_target: number | null;
              unit: string;
              breaks_json: string;
              color: string;
              space_id: string | null;
              archived_at: string | null;
            }
          | undefined)
      : undefined;
    const existing =
      rawHabit && isSpaceInAgentScope(rawHabit.space_id, agentSpaceScope) ? rawHabit : undefined;
    const habitSpaceId = existing
      ? existing.space_id
      : typeof payload.spaceId === "string"
        ? payload.spaceId
        : null;
    const entityScope =
      id && !existing
        ? undefined
        : habitSpaceId === null
          ? "in No Space"
          : `in ${nameOf("space", habitSpaceId)}`;
    if (cmd === "habits.delete") {
      fields.push({ field: "deletedAt", label: "State", before: "Active", after: "Deleted" });
      return {
        entityType: "habit",
        entityId: id,
        entityTitle: existing?.title ?? null,
        ...(entityScope ? { entityScope } : {}),
        action: "delete",
        fields,
      };
    }
    if (cmd === "habits.log") {
      const rawDateKeys = Array.isArray(payload.dateKeys)
        ? Array.from(
            new Set(
              payload.dateKeys.filter((d): d is string => typeof d === "string" && d.length > 0),
            ),
          ).sort()
        : [];
      if (rawDateKeys.length > 1) {
        fields.push({
          field: "dateKeys",
          label: "Dates",
          before: null,
          after: rawDateKeys.join(", "),
        });
      } else {
        const dateKey = rawDateKeys[0] ?? getStringProp(payload, "dateKey");
        if (dateKey) fields.push({ field: "dateKey", label: "Date", before: null, after: dateKey });
      }
      if (typeof payload.value === "number" && Number.isFinite(payload.value)) {
        const unit = existing?.unit?.trim();
        fields.push({
          field: "value",
          label: "Amount",
          before: null,
          after: unit ? `${payload.value} ${unit}` : String(payload.value),
        });
      }
      if (typeof payload.completed === "boolean") {
        fields.push({
          field: "completed",
          label: "Completed",
          before: null,
          after: payload.completed ? "Yes" : "No",
        });
      }
      if (typeof payload.note === "string" && payload.note.trim().length > 0) {
        fields.push({
          field: "note",
          label: "Note",
          before: null,
          after: clipText(payload.note, 64),
        });
      }
      appendUnhandledPayloadFields(
        fields,
        payload,
        new Set(["dateKey", "dateKeys", "completed", "value", "note"]),
        nameOf,
      );
      return {
        entityType: "habit",
        entityId: id,
        entityTitle: existing?.title ?? null,
        ...(entityScope ? { entityScope } : {}),
        action: "update",
        fields,
      };
    }
    const existingHabitRec: Record<string, unknown> | null = existing
      ? {
          title: existing.title,
          description: existing.description,
          targetPerWeek: existing.target_per_week,
          dailyTarget: existing.daily_target,
          unit: existing.unit,
          breaks: safeJsonParse(existing.breaks_json, []),
          color: existing.color,
          spaceId: existing.space_id,
          archivedAt: existing.archived_at,
        }
      : null;
    const isArchive =
      payload.archivedAt !== undefined && payload.archivedAt !== null && !existing?.archived_at;
    const isRestore = payload.archivedAt === null && Boolean(existing?.archived_at);
    const action = cmd.endsWith("create")
      ? "create"
      : isArchive
        ? "archive"
        : isRestore
          ? "restore"
          : "update";
    const knownHabitKeys = [
      "archivedAt",
      "title",
      "description",
      "targetPerWeek",
      "dailyTarget",
      "unit",
      "breaks",
      "color",
      "spaceId",
    ];
    for (const k of knownHabitKeys) {
      if (payload[k] !== undefined) {
        pushChangedField(
          fields,
          k,
          existingHabitRec ? existingHabitRec[k] : null,
          payload[k],
          nameOf,
        );
      }
    }
    appendUnhandledPayloadFields(
      fields,
      payload,
      new Set(knownHabitKeys),
      nameOf,
      existingHabitRec,
    );
    return {
      entityType: "habit",
      entityId: id,
      entityTitle: targetTitle(id, existing?.title, payload),
      ...(entityScope ? { entityScope } : {}),
      action,
      fields: prioritizeDestructiveDiffFields(fields),
    };
  }

  if (cmd.startsWith("fields.")) {
    const id = getStringProp(payload, "id");
    const existing = id ? getScopedFieldDefinition(id) : null;
    const action = cmd.startsWith("fields.delete")
      ? "delete"
      : cmd.startsWith("fields.create")
        ? "create"
        : "update";
    if (action === "delete") {
      fields.push({ field: "deletedAt", label: "State", before: "Active", after: "Deleted" });
    } else {
      appendUnhandledPayloadFields(
        fields,
        payload,
        new Set(action === "create" ? ["label"] : []),
        nameOf,
        existing as unknown as Record<string, unknown> | null,
      );
    }
    return {
      entityType: "field",
      entityId: id,
      entityTitle: targetTitle(id, existing?.label, payload, "label"),
      action,
      fields,
    };
  }

  // Return null for commands without a structured diff handler so the UI always displays full payload chips!
  return null;
}

function clipBasedOnSnippet(text: string, maxLen = 300): string {
  const normalized = text
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (normalized.length <= maxLen) return normalized;
  let out = "";
  for (const ch of normalized) {
    if (out.length + ch.length > maxLen - 1) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

function describeProposalBasedOn(
  ctx: CoreContext,
  basedOnItemId: string,
  agentSpaceScope?: AgentSpaceScope,
): ProposalBasedOn | undefined {
  const item = ctx.getItem(basedOnItemId);
  if (!item) return agentSpaceScope ? undefined : { itemId: basedOnItemId, title: null };
  if (agentSpaceScope && !isSpaceInAgentScope(item.spaceId, agentSpaceScope)) {
    return undefined;
  }
  const emailMeta = readItemEmailMeta(item);
  if (emailMeta) {
    const snippetText = [emailMeta.wrote, emailMeta.forwarded]
      .filter((part): part is string => Boolean(part?.trim()))
      .join("\n\n");
    return {
      itemId: item.id,
      title: item.title,
      sender: emailMeta.fromDisplay || emailMeta.from,
      snippet: snippetText ? clipBasedOnSnippet(snippetText, 300) : null,
    };
  }
  const plain = markdownToPlainText(item.description, { maxLength: 320 }).trim();
  return {
    itemId: item.id,
    title: item.title,
    sender: null,
    snippet: plain ? clipBasedOnSnippet(plain, 300) : null,
  };
}

/**
 * Computes human-readable `before -> after` field diffs for pending proposals only.
 * Never mutates state; gracefully tolerates missing/deleted target entities.
 */
export function computeProposalDiffs(
  ctx: CoreContext,
  proposals: readonly Proposal[],
  options: ComputeProposalDiffsOptions = {},
): Record<string, ProposalDiffSummary> {
  const pending = proposals.filter((p) => p.status === "pending");
  if (pending.length === 0) return {};

  const includeTextDiffs = options.includeTextDiffs ?? true;
  const agentSpaceScope = options.agentSpaceScope;
  const nameOf = scopedNameLookup(ctx, agentSpaceScope);
  const out: Record<string, ProposalDiffSummary> = {};
  for (const proposal of pending) {
    if (
      agentSpaceScope &&
      !resolveProposalSpaceIds(ctx, proposal).every((sid) =>
        isSpaceInAgentScope(sid, agentSpaceScope),
      )
    ) {
      continue;
    }
    const summary = computeSingleProposalDiff(
      ctx,
      proposal,
      nameOf,
      includeTextDiffs,
      agentSpaceScope,
    );
    if (summary) {
      const affected = summary.stale
        ? undefined
        : describeAffectedItems(ctx, proposal, { agentSpaceScope });
      const notes = summary.stale
        ? []
        : describeProposalNotes(ctx, proposal, summary.action, { agentSpaceScope });
      const basedOn = proposal.basedOnItemId
        ? describeProposalBasedOn(ctx, proposal.basedOnItemId, agentSpaceScope)
        : undefined;
      out[proposal.id] = {
        ...summary,
        ...(affected ? { affected } : {}),
        ...(notes.length > 0 ? { notes } : {}),
        ...(basedOn ? { basedOn } : {}),
      };
    }
  }
  return out;
}

/** The waiting ones that a person can approve in one go, or allow without being asked again. */
export function findHarmlessProposals(ctx: CoreContext, proposals: readonly Proposal[]): string[] {
  const access = getAgentAccess(ctx);
  if (access.globalMode === "disabled") return [];
  const archivedSpaceIds = getArchivedSpaceIds(ctx);
  return proposals
    .filter(
      (proposal) =>
        proposal.status === "pending" &&
        isProposalPayloadSafeForAutoApprove(ctx, proposal) &&
        isProposalAccessibleForAgents(ctx, proposal, access) &&
        !proposalTouchesArchivedSpace(ctx, proposal, archivedSpaceIds),
    )
    .map((proposal) => proposal.id);
}

/**
 * Human-only batch approval for an explicit snapshot of non-tainted, non-destructive
 * (STANDING_ORDER_ALLOWED_COMMANDS) pending proposals.
 *
 * Runs inside an outer `BEGIN IMMEDIATE` transaction (preventing TOCTOU races) with a nested
 * SQLite `SAVEPOINT` per proposal so one failing proposal rolls back cleanly while all earlier
 * approved proposals stay committed under ONE undoable/redoable `batchId`.
 */
export function approveSafeProposals(
  ctx: CoreContext,
  input: ApproveSafeProposalsInput,
  executor: (proposal: Proposal, execOptions: MutationOptions) => unknown,
  options: MutationOptions = {},
): ApproveSafeProposalsResult {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError(
      "FORBIDDEN",
      "Only a human user may batch-approve proposals (agents cannot self-approve)",
    );
  }

  // Deduplicate IDs while preserving submission order
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const id of input.proposalIds) {
    if (!seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }

  const batchId = options.batchId ?? randomUUID();
  const resolvedBy = options.actor?.id ?? "local";
  const executed: Proposal[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  const failed: Array<{ id: string; error: string }> = [];

  ctx.conn.transaction(() => {
    const access = getAgentAccess(ctx);
    const archivedSpaceIds = getArchivedSpaceIds(ctx);
    for (const id of uniqueIds) {
      const proposal = getProposal(ctx, id);
      if (!proposal) {
        skipped.push({ id, reason: "Proposal not found" });
        continue;
      }
      if (proposal.status !== "pending") {
        skipped.push({ id, reason: `Proposal is already ${proposal.status}` });
        continue;
      }
      if (proposal.tainted) {
        skipped.push({
          id,
          reason: "It is based on text from outside, so it has to be approved on its own",
        });
        continue;
      }
      if (
        !SAFE_PROPOSAL_COMMAND_SET.has(proposal.commandId) ||
        !isProposalPayloadSafeForAutoApprove(ctx, proposal)
      ) {
        skipped.push({
          id,
          reason: "It needs a closer look, so it has to be approved on its own",
        });
        continue;
      }
      if (
        input.spaceId !== undefined &&
        (input.spaceId === null
          ? proposal.spaceId !== null
          : !proposalTouchesSpace(ctx, proposal.id, input.spaceId))
      ) {
        skipped.push({ id, reason: "It belongs to a different Space" });
        continue;
      }
      if (!isProposalAccessibleForAgents(ctx, proposal, access)) {
        skipped.push({ id, reason: "Agents are off in this Space" });
        continue;
      }
      if (proposalTouchesArchivedSpace(ctx, proposal, archivedSpaceIds)) {
        skipped.push({ id, reason: "This Space is archived" });
        continue;
      }

      const execOptions: MutationOptions = {
        actor: { type: "agent", id: proposal.requestedBy },
        batchId,
        threadId: proposal.threadId,
        humanApproved: true,
      };

      try {
        const updated = ctx.conn.transaction(() => {
          const result = executor(proposal, execOptions);
          const now = ctx.nowIso();
          const resultObj =
            result && typeof result === "object"
              ? (result as Record<string, unknown>)
              : { value: result ?? null };

          const updateRes = ctx.conn.db
            .prepare(
              `UPDATE proposals
               SET status = 'executed', resolved_by = ?, result_json = ?, error = NULL, resolved_at = ?
               WHERE id = ? AND status = 'pending'`,
            )
            .run(resolvedBy, JSON.stringify(resultObj), now, proposal.id);
          if (updateRes.changes !== 1) {
            throw new B4WorkError(
              "CONFLICT",
              `"${proposal.title}" is no longer waiting for approval.`,
            );
          }

          ctx.recordEvent({
            options: { ...options, batchId },
            action: "proposal.executed",
            entityType: "proposal",
            entityId: proposal.id,
            summary: `Approved "${proposal.title}"`,
            patchBefore: { status: "pending" },
            patchAfter: { status: "executed", batchId },
          });

          const reloaded = getProposal(ctx, proposal.id);
          if (!reloaded) throw new B4WorkError("NOT_FOUND", `Proposal not found: ${proposal.id}`);
          return reloaded;
        });
        executed.push(updated);
      } catch (err) {
        const message = formatProposalFailureMessage(err);
        const now = ctx.nowIso();
        const failRes = ctx.conn.db
          .prepare(
            `UPDATE proposals
             SET status = 'failed', resolved_by = ?, error = ?, resolved_at = ?
             WHERE id = ? AND status = 'pending'`,
          )
          .run(resolvedBy, message, now, proposal.id);

        if (failRes.changes === 1) {
          ctx.recordEvent({
            options: { ...options, batchId: null },
            action: "proposal.failed",
            entityType: "proposal",
            entityId: proposal.id,
            summary: `Approved "${proposal.title}", but it failed: ${message}`,
            patchBefore: { status: "pending" },
            patchAfter: { status: "failed", error: message },
          });
        }
        failed.push({ id: proposal.id, error: message });
      }
    }
  });

  return {
    batchId: executed.length > 0 ? batchId : null,
    executed,
    skipped,
    failed,
  };
}

/**
 * Resolves every Space ID touched by `proposal` (both its recorded `spaceId` and every entity or
 * destination Space referenced in `proposal.payload`). Used so multi-Space proposals or proposals
 * whose target later moved into a closed Space never leak to scoped agent callers.
 */
export function resolveProposalSpaceIds(
  ctx: CoreContext,
  proposal: Pick<Proposal, "spaceId" | "commandId" | "payload"> & {
    basedOnItemId?: string | null;
  },
): Array<string | null> {
  const touched = new Set<string | null>();
  const payload = proposal.payload;
  const cmd = proposal.commandId;
  const isMultiSpaceBulk =
    cmd === "items.bulk_update" ||
    cmd === "items.bulk_delete" ||
    cmd === "items.create_plan" ||
    cmd === "board.reorder_items" ||
    cmd === "items.reorder_subtasks";

  if (!isMultiSpaceBulk || proposal.spaceId !== null) {
    touched.add(proposal.spaceId);
  }

  const lookupSpaceId = (table: string, id: unknown): string | null | undefined => {
    if (typeof id !== "string" || !id) return undefined;
    const row = ctx.conn.db.prepare(`SELECT space_id FROM ${table} WHERE id = ?`).get(id) as
      | { space_id: string | null }
      | undefined;
    return row ? row.space_id : undefined;
  };
  const addFromTable = (table: string, id: unknown, ignoreNull = false) => {
    const sid = lookupSpaceId(table, id);
    if (sid !== undefined && (!ignoreNull || sid !== null)) {
      touched.add(sid);
    }
  };
  const addFromIds = (table: string, value: unknown, ignoreNull = false) => {
    if (!Array.isArray(value)) return;
    for (const id of value) addFromTable(table, id, ignoreNull);
  };

  if (typeof payload.spaceId === "string" || payload.spaceId === null) {
    touched.add(payload.spaceId);
  }
  if (payload.patch && typeof payload.patch === "object" && !Array.isArray(payload.patch)) {
    const patch = payload.patch as Record<string, unknown>;
    if (typeof patch.spaceId === "string" || patch.spaceId === null) {
      touched.add(patch.spaceId);
    }
    addFromTable("items", patch.parentId);
    addFromTable("statuses", patch.statusId);
    addFromTable("lists", patch.listId);
    addFromTable("cycles", patch.cycleId);
    addFromIds("items", patch.blockedByIds);
    addFromIds("labels", patch.labelIds, true);
    addFromIds("labels", patch.addLabelIds, true);
    addFromIds("labels", patch.removeLabelIds, true);
  }

  addFromTable("items", payload.itemId);
  addFromTable("items", proposal.basedOnItemId);
  addFromTable("items", payload.parentId);
  addFromTable("items", payload.linkedItemId);
  addFromTable("statuses", payload.statusId);
  addFromTable("statuses", payload.fallbackStatusId);
  addFromTable("lists", payload.listId);
  addFromTable("cycles", payload.cycleId);
  addFromTable("cycles", payload.moveOpenItemsTo);
  addFromIds("items", payload.ids);
  addFromIds("items", payload.itemIds);
  addFromIds("items", payload.blockedByIds);
  addFromIds("labels", payload.labelIds, true);
  addFromIds("labels", payload.addLabelIds, true);
  addFromIds("labels", payload.removeLabelIds, true);

  if (Array.isArray(payload.moves)) {
    for (const move of payload.moves) {
      if (!move || typeof move !== "object") continue;
      const moveObj = move as Record<string, unknown>;
      addFromTable("items", moveObj.id);
      addFromTable("statuses", moveObj.statusId);
    }
  }

  if (cmd === "items.create_plan" && Array.isArray(payload.items)) {
    for (const rawItem of payload.items) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const itemObj = rawItem as Record<string, unknown>;
      if (typeof itemObj.spaceId === "string" || itemObj.spaceId === null) {
        touched.add(itemObj.spaceId);
      } else if (typeof itemObj.parentId === "string") {
        addFromTable("items", itemObj.parentId);
      } else if (typeof itemObj.listId === "string") {
        addFromTable("lists", itemObj.listId);
      } else {
        touched.add(null);
      }
      addFromTable("items", itemObj.parentId);
      addFromTable("lists", itemObj.listId);
      addFromTable("statuses", itemObj.statusId);
      addFromTable("cycles", itemObj.cycleId);
      addFromIds("labels", itemObj.labelIds, true);
      addFromIds("items", itemObj.blockedByIds);
      if (Array.isArray(itemObj.subtasks)) {
        for (const rawSub of itemObj.subtasks) {
          if (!rawSub || typeof rawSub !== "object") continue;
          const subObj = rawSub as Record<string, unknown>;
          addFromTable("lists", subObj.listId);
          addFromTable("statuses", subObj.statusId);
          addFromTable("cycles", subObj.cycleId);
          addFromIds("labels", subObj.labelIds, true);
          addFromIds("items", subObj.blockedByIds);
        }
      }
    }
  }

  if (typeof payload.id === "string" && payload.id) {
    if (cmd === "spaces.update" || cmd === "spaces.delete") {
      touched.add(payload.id);
    } else if (cmd.startsWith("lists.")) {
      addFromTable("lists", payload.id);
    } else if (cmd.startsWith("pages.")) {
      addFromTable("pages", payload.id);
    } else if (cmd.startsWith("habits.")) {
      addFromTable("habits", payload.id);
    } else if (cmd.startsWith("cycles.")) {
      addFromTable("cycles", payload.id);
    } else if (cmd.startsWith("labels.")) {
      addFromTable("labels", payload.id);
    } else if (cmd.startsWith("statuses.")) {
      addFromTable("statuses", payload.id);
    } else if (cmd === "fields.update_definition" || cmd === "fields.delete_definition") {
      addFromTable("field_definitions", payload.id);
    } else if (cmd.startsWith("standing_orders.")) {
      addFromTable("standing_orders", payload.id);
    } else if (cmd === "items.update_comment" || cmd === "items.delete_comment") {
      const commentRow = ctx.conn.db
        .prepare(
          `SELECT i.space_id FROM item_comments c JOIN items i ON i.id = c.item_id WHERE c.id = ?`,
        )
        .get(payload.id) as { space_id: string | null } | undefined;
      if (commentRow) touched.add(commentRow.space_id);
    } else {
      addFromTable("items", payload.id);
    }
  }

  if (typeof payload.habitId === "string" && payload.habitId) {
    addFromTable("habits", payload.habitId);
  }
  addFromIds("habits", payload.habitIds);
  addFromIds("lists", payload.listIds);
  if (Array.isArray(payload.spaceIds)) {
    for (const sid of payload.spaceIds) {
      if (typeof sid === "string" && sid) touched.add(sid);
    }
  }

  if (touched.size === 0) {
    touched.add(proposal.spaceId);
  }
  return Array.from(touched);
}
