import {
  type AnsweredByUserItem,
  type AnsweredByUserKind,
  formatOpenQuestionsNote,
  type Item,
  type LatestUserAnswer,
  readHandedIn,
  T3_THREAD_PREFIX,
} from "@b4work/contracts";
import type { AgentSpaceScope, CoreContext } from "./context.ts";
import { getSetBy } from "./itemEvents.ts";
import { safeJsonParse } from "./mappers.ts";

const APPROVAL_BRIEFING_WINDOW_MS = 24 * 60 * 60 * 1000;

interface CommentSnippetRow {
  rowid: number;
  id: string;
  kind: string;
  body: string;
  created_at: string;
}

function firstParagraph(body: string): string | null {
  const first = body.split(/\r?\n\r?\n/, 1)[0]?.trim() || body.trim();
  return first || null;
}

/**
 * Records that an agent has read or written an item up through its current latest comment.
 * Returns `true` when this advances past a previously unread human `answer` or `approved` comment.
 */
export function recordAgentItemRead(
  ctx: Pick<CoreContext, "conn" | "nowIso">,
  itemId: string,
  agentKey: string,
): boolean {
  const key = agentKey.trim().slice(0, 64);
  if (!key) return false;

  const state = ctx.conn.db
    .prepare(
      `SELECT EXISTS(SELECT 1 FROM items WHERE id = ?) AS exists_item,
              COALESCE(
                (SELECT MAX(rowid) FROM item_comments WHERE item_id = ? AND deleted_at IS NULL),
                0
              ) AS max_rowid`,
    )
    .get(itemId, itemId) as { exists_item: number; max_rowid: number } | undefined;
  if (!state || state.exists_item === 0) return false;

  const prev = ctx.conn.db
    .prepare("SELECT last_comment_rowid FROM agent_item_reads WHERE agent_key = ? AND item_id = ?")
    .get(key, itemId) as { last_comment_rowid: number } | undefined;
  const prevRowid = prev?.last_comment_rowid ?? -1;

  const hadUnreadHumanDecision =
    state.max_rowid > prevRowid &&
    Boolean(
      ctx.conn.db
        .prepare(
          `SELECT 1
           FROM item_comments
           WHERE item_id = ?
             AND deleted_at IS NULL
             AND actor_type = 'user'
             AND kind IN ('answer', 'approved')
             AND rowid > ?
             AND rowid <= ?
           LIMIT 1`,
        )
        .get(itemId, prevRowid, state.max_rowid),
    );

  const now = ctx.nowIso();
  ctx.conn.db
    .prepare(
      `INSERT INTO agent_item_reads (agent_key, item_id, read_at, last_comment_rowid)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(agent_key, item_id) DO UPDATE
         SET read_at = excluded.read_at,
             last_comment_rowid = MAX(agent_item_reads.last_comment_rowid, excluded.last_comment_rowid)`,
    )
    .run(key, itemId, now, state.max_rowid);

  return hadUnreadHumanDecision;
}

/**
 * Whether `item.waitingNote` is still a human answer written via reply (such as "June") rather
 * than a handoff instruction or an agent's own status note.
 */
export function isWaitingNoteFromUserAnswer(
  ctx: Pick<CoreContext, "conn">,
  item: Pick<Item, "id" | "waitingOn" | "waitingNote">,
): boolean {
  if (item.waitingOn !== "agent" || item.waitingNote === null) return false;
  const latest = ctx.conn.db
    .prepare(
      `SELECT actor_type, kind
       FROM item_comments
       WHERE item_id = ?
         AND deleted_at IS NULL
         AND (actor_type = 'agent' OR kind IN ('answer', 'handoff', 'question'))
       ORDER BY rowid DESC
       LIMIT 1`,
    )
    .get(item.id) as { actor_type: string; kind: string } | undefined;
  if (latest?.actor_type !== "user" || latest.kind !== "answer") return false;
  return getSetBy(ctx, item, "waitingNote")?.type === "user";
}

function readReplyBatchPrompt(
  ctx: Pick<CoreContext, "conn">,
  itemId: string,
  commentId: string,
): { kind: "answer" | "changes"; question: string } | null {
  const commentEvent = ctx.conn.db
    .prepare(
      `SELECT batch_id
       FROM event_log
       WHERE entity_type = 'comment' AND entity_id = ? AND action = 'comment.created'
       ORDER BY seq DESC
       LIMIT 1`,
    )
    .get(commentId) as { batch_id: string | null } | undefined;
  if (!commentEvent?.batch_id) return null;

  const itemEvent = ctx.conn.db
    .prepare(
      `SELECT patch_before_json
       FROM event_log
       WHERE batch_id = ? AND entity_type = 'item' AND entity_id = ? AND action = 'item.updated'
       ORDER BY seq DESC
       LIMIT 1`,
    )
    .get(commentEvent.batch_id, itemId) as { patch_before_json: string | null } | undefined;
  if (!itemEvent?.patch_before_json) return null;

  const before = safeJsonParse<Record<string, unknown> | null>(itemEvent.patch_before_json, null);
  if (before?.waitingOn !== "me") return null;
  if (typeof before.waitingNote !== "string" || !before.waitingNote.trim()) return null;

  const handedIn = readHandedIn({ waitingOn: "me", waitingNote: before.waitingNote });
  if (handedIn !== null) {
    return { kind: "changes", question: handedIn };
  }
  return { kind: "answer", question: before.waitingNote.trim() };
}

function classifyUserAnswerComment(
  ctx: Pick<CoreContext, "conn">,
  itemId: string,
  comment: CommentSnippetRow,
): { kind: AnsweredByUserKind; question: string | null } {
  const fromBatch = readReplyBatchPrompt(ctx, itemId, comment.id);
  if (fromBatch) {
    return {
      kind: comment.kind === "approved" ? "approved" : fromBatch.kind,
      question: fromBatch.question,
    };
  }

  // Fallback when the reply wasn't directly transitioning from waitingOn="me" (for instance,
  // a second follow-up reply while already waiting on the agent, or an imported comment).
  const prior = ctx.conn.db
    .prepare(
      `SELECT rowid, kind, body
       FROM item_comments
       WHERE item_id = ?
         AND deleted_at IS NULL
         AND actor_type = 'agent'
         AND kind IN ('question', 'handoff')
         AND rowid < ?
       ORDER BY rowid DESC
       LIMIT 1`,
    )
    .get(itemId, comment.rowid) as { rowid: number; kind: string; body: string } | undefined;

  // Check if an earlier user answer in the same consecutive reply chain transitioned from waitingOn="me"
  const earliestInChain = ctx.conn.db
    .prepare(
      `SELECT id
       FROM item_comments
       WHERE item_id = ?
         AND deleted_at IS NULL
         AND actor_type = 'user'
         AND kind = 'answer'
         AND rowid > ?
         AND rowid < ?
       ORDER BY rowid ASC
       LIMIT 1`,
    )
    .get(itemId, prior?.rowid ?? 0, comment.rowid) as { id: string } | undefined;
  if (earliestInChain) {
    const chainPrompt = readReplyBatchPrompt(ctx, itemId, earliestInChain.id);
    if (chainPrompt) {
      return {
        kind: comment.kind === "approved" ? "approved" : chainPrompt.kind,
        question: chainPrompt.question,
      };
    }
  }

  if (comment.kind === "approved") {
    return { kind: "approved", question: prior ? firstParagraph(prior.body) : null };
  }
  if (prior?.kind === "question") {
    return { kind: "answer", question: firstParagraph(prior.body) };
  }
  if (prior?.kind === "handoff" && prior.body.trim() !== "Started work") {
    return { kind: "changes", question: firstParagraph(prior.body) };
  }
  return { kind: "answer", question: null };
}

/**
 * Returns the subset of `itemIds` that are open `waitingOn = 'agent'` items whose latest human
 * `answer` has not yet been read or acted on by an agent.
 *
 * When `agentKey` is omitted (human UI), replies already delivered to a T3 Code chat (`t3:...`)
 * count as delivered, and any agent read/write marks the answer as read.
 * When `agentKey` is set (agent caller), unreadness is checked specifically for that `agentKey`.
 */
export function getUnreadAnswerItemIds(
  ctx: Pick<CoreContext, "conn">,
  itemIds: readonly string[],
  options: { agentKey?: string; includeT3Delivered?: boolean } = {},
): string[] {
  const uniqueIds = Array.from(new Set(itemIds));
  if (uniqueIds.length === 0) return [];

  const agentKey = options.agentKey?.trim().slice(0, 64) || null;
  const includeT3Delivered = Boolean(options.includeT3Delivered);
  const unread: string[] = [];

  for (let start = 0; start < uniqueIds.length; start += 400) {
    const chunk = uniqueIds.slice(start, start + 400);
    const placeholders = chunk.map(() => "?").join(", ");
    const params: Array<string> = [...chunk];
    const t3Clause = includeT3Delivered
      ? ""
      : `AND (c.thread_id IS NULL OR c.thread_id NOT LIKE '${T3_THREAD_PREFIX}%')`;
    const readClause = agentKey
      ? `AND NOT EXISTS (
           SELECT 1 FROM agent_item_reads r
           WHERE r.item_id = i.id AND r.agent_key = ? AND r.last_comment_rowid >= c.rowid
         )`
      : `AND NOT EXISTS (
           SELECT 1 FROM agent_item_reads r
           WHERE r.item_id = i.id AND r.last_comment_rowid >= c.rowid
         )`;
    if (agentKey) params.push(agentKey);

    const rows = ctx.conn.db
      .prepare(
        `SELECT i.id
         FROM items i
         LEFT JOIN spaces sp ON sp.id = i.space_id
         LEFT JOIN statuses st ON st.id = i.status_id
         JOIN item_comments c
           ON c.item_id = i.id
          AND c.rowid = (
            SELECT MAX(rowid)
            FROM item_comments
            WHERE item_id = i.id
              AND deleted_at IS NULL
              AND actor_type = 'user'
              AND kind = 'answer'
          )
         WHERE i.id IN (${placeholders})
           AND i.deleted_at IS NULL
           AND i.archived_at IS NULL
           AND i.completed_at IS NULL
           AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
           AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
           AND i.waiting_on = 'agent'
           ${t3Clause}
           AND NOT EXISTS (
             SELECT 1 FROM item_comments later
             WHERE later.item_id = i.id
               AND later.deleted_at IS NULL
               AND later.rowid > c.rowid
               AND (later.actor_type = 'agent' OR later.kind = 'handoff')
           )
           ${readClause}`,
      )
      .all(...params) as Array<{ id: string }>;

    for (const row of rows) unread.push(row.id);
  }

  return unread;
}

function collectBundledQuestionRoundAnswers(
  ctx: Pick<CoreContext, "conn">,
  itemId: string,
  comment: CommentSnippetRow,
  fallbackQuestion: string | null,
): { answer: string; question: string | null } {
  if (comment.kind !== "answer") {
    return { answer: comment.body, question: fallbackQuestion };
  }
  const lastBreak = ctx.conn.db
    .prepare(
      `SELECT MAX(rowid) AS max_rowid
       FROM item_comments
       WHERE item_id = ?
         AND deleted_at IS NULL
         AND rowid < ?
         AND (
           (actor_type = 'agent' AND kind IN ('question', 'handoff'))
           OR (actor_type = 'user' AND kind = 'handoff')
         )`,
    )
    .get(itemId, comment.rowid) as { max_rowid: number | null } | undefined;
  const afterRowid = lastBreak?.max_rowid ?? 0;
  const earlier = ctx.conn.db
    .prepare(
      `SELECT body
       FROM item_comments
       WHERE item_id = ?
         AND deleted_at IS NULL
         AND actor_type = 'user'
         AND kind = 'answer'
         AND rowid > ?
         AND rowid < ?
         AND body LIKE '> %'
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(itemId, afterRowid, comment.rowid) as Array<{ body: string }>;
  if (earlier.length === 0) {
    return { answer: comment.body, question: fallbackQuestion };
  }
  const allBodies = [...earlier.map(({ body }) => body), comment.body];
  const quotedQuestions = allBodies
    .map((body) => {
      const firstLine = body.split(/\r?\n/, 1)[0] ?? "";
      return firstLine.startsWith("> ") ? firstLine.slice(2).trim() : "";
    })
    .filter(Boolean);
  const question =
    quotedQuestions.length > 0
      ? formatOpenQuestionsNote(quotedQuestions.map((q) => ({ question: q })))
      : fallbackQuestion;
  return { answer: allBodies.join("\n\n"), question };
}

/**
 * Lists unread user answers (`kind: "answer"`), change requests (`kind: "changes"`), and recent
 * Looks good approvals (`kind: "approved"`, for up to 24 hours) for an agent's briefing, strictly
 * scoped to Spaces where Agents is enabled.
 */
export function listAnsweredByUser(
  ctx: Pick<CoreContext, "conn" | "nowIso" | "listEffectiveModules" | "isModuleEnabled">,
  options: {
    agentKey: string;
    agentSpaceScope?: AgentSpaceScope;
    limit?: number;
  },
): AnsweredByUserItem[] {
  const agentKey = options.agentKey.trim().slice(0, 64) || "mcp-agent";
  const agentsMode =
    ctx.listEffectiveModules().find((m) => m.manifest.id === "agents")?.globalMode ?? "disabled";
  if (agentsMode === "disabled") return [];

  const limit = Math.max(1, Math.min(options.limit ?? 50, 100));
  const nowMs = Date.parse(ctx.nowIso());
  const cutoff24h = new Date(
    (Number.isNaN(nowMs) ? Date.now() : nowMs) - APPROVAL_BRIEFING_WINDOW_MS,
  ).toISOString();

  const scopeClauses: string[] = [];
  const scopeParams: Array<string | number> = [];
  if (options.agentSpaceScope) {
    const { allowsGlobal, allowedSpaceIds } = options.agentSpaceScope;
    if (allowsGlobal) {
      if (allowedSpaceIds.length === 0) {
        scopeClauses.push("i.space_id IS NULL");
      } else {
        scopeClauses.push(
          `(i.space_id IS NULL OR i.space_id IN (${allowedSpaceIds.map(() => "?").join(", ")}))`,
        );
        scopeParams.push(...allowedSpaceIds);
      }
    } else {
      if (allowedSpaceIds.length === 0) return [];
      scopeClauses.push(`i.space_id IN (${allowedSpaceIds.map(() => "?").join(", ")})`);
      scopeParams.push(...allowedSpaceIds);
    }
  }

  const extraScopeSql = scopeClauses.length > 0 ? `AND ${scopeClauses.join(" AND ")}` : "";
  const sqlLimit = options.agentSpaceScope ? limit : Math.min(limit * 4, 200);

  const rows = ctx.conn.db
    .prepare(
      `WITH latest_human AS (
         SELECT item_id, MAX(rowid) AS max_rowid
         FROM item_comments
         WHERE deleted_at IS NULL
           AND actor_type = 'user'
           AND kind IN ('answer', 'approved')
         GROUP BY item_id
       )
       SELECT
         i.id AS item_id,
         i.title AS item_title,
         i.space_id AS space_id,
         c.rowid AS rowid,
         c.id AS id,
         c.kind AS kind,
         c.body AS body,
         c.created_at AS created_at
       FROM latest_human lh
       JOIN item_comments c ON c.rowid = lh.max_rowid
       JOIN items i ON i.id = c.item_id
       LEFT JOIN spaces sp ON sp.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL
         AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
         ${extraScopeSql}
         AND NOT EXISTS (
           SELECT 1 FROM agent_item_reads r
           WHERE r.agent_key = ?
             AND r.item_id = i.id
             AND r.last_comment_rowid >= c.rowid
         )
         AND NOT EXISTS (
           SELECT 1 FROM item_comments later
           WHERE later.item_id = i.id
             AND later.deleted_at IS NULL
             AND later.rowid > c.rowid
             AND (later.actor_type = 'agent' OR later.kind = 'handoff')
         )
         AND (
           (
             c.kind = 'answer'
             AND i.waiting_on = 'agent'
             AND i.completed_at IS NULL
             AND i.archived_at IS NULL
             AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
           )
           OR (
             c.kind = 'approved'
             AND i.completed_at IS NOT NULL
             AND c.created_at >= ?
           )
         )
       ORDER BY c.created_at DESC, c.rowid DESC
       LIMIT ?`,
    )
    .all(...scopeParams, agentKey, cutoff24h, sqlLimit) as unknown as Array<
    CommentSnippetRow & {
      item_id: string;
      item_title: string;
      space_id: string | null;
    }
  >;

  const allowedCache = new Map<string, boolean>();
  const canSeeSpace = (spaceId: string | null): boolean => {
    if (options.agentSpaceScope) return true;
    if (spaceId === null) return agentsMode === "enabled";
    const cached = allowedCache.get(spaceId);
    if (cached !== undefined) return cached;
    const ok = ctx.isModuleEnabled("agents", spaceId);
    allowedCache.set(spaceId, ok);
    return ok;
  };

  const out: AnsweredByUserItem[] = [];
  for (const row of rows) {
    if (!canSeeSpace(row.space_id)) continue;
    const { kind, question: baseQuestion } = classifyUserAnswerComment(ctx, row.item_id, row);
    const { answer, question } = collectBundledQuestionRoundAnswers(
      ctx,
      row.item_id,
      row,
      baseQuestion,
    );
    out.push({
      itemId: row.item_id,
      title: row.item_title,
      spaceId: row.space_id,
      kind,
      question,
      answer,
      answeredAt: row.created_at,
    });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Latest human `answer` or `approved` comment on an item that has not been superseded by a newer
 * agent question/handoff or human handoff (used by `GET /api/items/:id` and `b4work wait`).
 */
export function getLatestUserAnswerForItem(
  ctx: Pick<CoreContext, "conn">,
  itemId: string,
): LatestUserAnswer | null {
  const row = ctx.conn.db
    .prepare(
      `SELECT rowid, id, kind, body, created_at
       FROM item_comments
       WHERE item_id = ?
         AND deleted_at IS NULL
         AND actor_type = 'user'
         AND kind IN ('answer', 'approved')
         AND NOT EXISTS (
           SELECT 1 FROM item_comments later
           WHERE later.item_id = item_comments.item_id
             AND later.deleted_at IS NULL
             AND later.rowid > item_comments.rowid
             AND (
               (later.actor_type = 'agent' AND later.kind IN ('question', 'handoff'))
               OR (later.actor_type = 'user' AND later.kind = 'handoff')
             )
         )
       ORDER BY rowid DESC
       LIMIT 1`,
    )
    .get(itemId) as unknown as CommentSnippetRow | undefined;

  if (!row) return null;
  const { kind, question: baseQuestion } = classifyUserAnswerComment(ctx, itemId, row);
  const { answer, question } = collectBundledQuestionRoundAnswers(ctx, itemId, row, baseQuestion);
  return {
    commentId: row.id,
    kind,
    question,
    answer,
    answeredAt: row.created_at,
  };
}
