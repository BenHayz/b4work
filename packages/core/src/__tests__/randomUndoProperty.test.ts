import type { Item, Label, Page, SpaceTemplate, Status, StatusGroup } from "@b4work/contracts";
import { isValidOrderKey } from "@b4work/contracts";
import { generateOrderKeyBetween } from "@b4work/contracts/order";
import { isOpenGroup } from "@b4work/contracts/statuses";
import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { B4WorkError } from "../errors.ts";

// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG (Mulberry32)
// ---------------------------------------------------------------------------

interface Rng {
  readonly seed: number;
  next(): number;
  int(maxExclusive: number): number;
  bool(probability?: number): boolean;
  pick<T>(items: readonly T[]): T;
}

function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    seed,
    next,
    int: (maxExclusive: number) => Math.floor(next() * maxExclusive),
    bool: (probability = 0.5) => next() < probability,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T,
  };
}

// ---------------------------------------------------------------------------
// Full Database Snapshot & Invariant Checker
// ---------------------------------------------------------------------------

interface TrashedItemSnap {
  id: string;
  spaceId: string | null;
  statusId: string | null;
  completedAt: string | null;
  parentId: string | null;
  archivedAt: string | null;
}

interface TrashedPageSnap {
  id: string;
  spaceId: string | null;
  linkedItemId: string | null;
}

interface DbSnapshot {
  spaces: Record<string, Record<string, unknown>>;
  statuses: Record<string, Record<string, unknown>>;
  fieldDefinitions: Record<string, Record<string, unknown>>;
  labels: Record<string, Record<string, unknown>>;
  cycles: Record<string, Record<string, unknown>>;
  items: Record<string, Record<string, unknown>>;
  trashedItems: Record<string, TrashedItemSnap>;
  pages: Record<string, Record<string, unknown>>;
  trashedPages: Record<string, TrashedPageSnap>;
  habits: Record<string, Record<string, unknown>>;
  habitEntries: Record<string, Record<string, unknown>>;
  comments: Record<string, Record<string, unknown>>;
  focusSessions: Record<string, Record<string, unknown>>;
  todayOrder: unknown;
  pinnedEntries: unknown;
}

function parseJson(raw: string | null): unknown {
  if (raw === null) return null;
  return JSON.parse(raw);
}

function normalizeAppState(core: B4WorkCore, key: string): unknown {
  const row = core.conn.db.prepare("SELECT value_json FROM app_state WHERE key = ?").get(key) as
    | { value_json: string }
    | undefined;
  return row ? JSON.parse(row.value_json) : null;
}

function captureSnapshot(core: B4WorkCore): DbSnapshot {
  const db = core.conn.db;

  const spaces: Record<string, Record<string, unknown>> = {};
  for (const r of db
    .prepare(
      `SELECT id, slug, name, description, icon, color, template, repo_path,
              position, archived_at, settings_json
       FROM spaces WHERE deleted_at IS NULL ORDER BY id ASC`,
    )
    .all() as Array<Record<string, unknown>>) {
    spaces[String(r.id)] = {
      id: r.id,
      slug: r.slug,
      name: r.name,
      description: r.description,
      icon: r.icon,
      color: r.color,
      template: r.template,
      repoPath: r.repo_path,
      position: r.position,
      archivedAt: r.archived_at,
      settings: parseJson(r.settings_json as string),
    };
  }

  const statuses: Record<string, Record<string, unknown>> = {};
  for (const r of db
    .prepare(
      `SELECT st.id, st.space_id, st."group", st.name, st.color, st.position, st.is_default
       FROM statuses st
       JOIN spaces s ON s.id = st.space_id
       WHERE s.deleted_at IS NULL
       ORDER BY st.id ASC`,
    )
    .all() as Array<Record<string, unknown>>) {
    statuses[String(r.id)] = {
      id: r.id,
      spaceId: r.space_id,
      group: r.group,
      name: r.name,
      color: r.color,
      position: r.position,
      isDefault: Boolean(r.is_default),
    };
  }

  const fieldDefinitions: Record<string, Record<string, unknown>> = {};
  for (const r of db
    .prepare(
      `SELECT f.id, f.space_id, f.key, f.label, f.type, f.options_json, f.position
       FROM field_definitions f
       JOIN spaces s ON s.id = f.space_id
       WHERE f.deleted_at IS NULL AND s.deleted_at IS NULL
       ORDER BY f.id ASC`,
    )
    .all() as Array<Record<string, unknown>>) {
    fieldDefinitions[String(r.id)] = {
      id: r.id,
      spaceId: r.space_id,
      key: r.key,
      label: r.label,
      type: r.type,
      options: parseJson(r.options_json as string),
      position: r.position,
    };
  }

  const labels: Record<string, Record<string, unknown>> = {};
  for (const r of db
    .prepare(
      `SELECT l.id, l.space_id, l.name, l.color
       FROM labels l
       LEFT JOIN spaces s ON s.id = l.space_id
       WHERE l.deleted_at IS NULL AND (l.space_id IS NULL OR s.deleted_at IS NULL)
       ORDER BY l.id ASC`,
    )
    .all() as Array<Record<string, unknown>>) {
    labels[String(r.id)] = {
      id: r.id,
      spaceId: r.space_id,
      name: r.name,
      color: r.color,
    };
  }

  const cycles: Record<string, Record<string, unknown>> = {};
  for (const r of db
    .prepare(
      `SELECT c.id, c.space_id, c.name, c.description, c.start_date, c.end_date, c.status,
              c.finished_summary_json
       FROM cycles c
       JOIN spaces s ON s.id = c.space_id
       WHERE c.deleted_at IS NULL AND s.deleted_at IS NULL
       ORDER BY c.id ASC`,
    )
    .all() as Array<Record<string, unknown>>) {
    cycles[String(r.id)] = {
      id: r.id,
      spaceId: r.space_id,
      name: r.name,
      description: r.description,
      startDate: r.start_date,
      endDate: r.end_date,
      status: r.status,
      finishedSummary: parseJson(r.finished_summary_json as string | null),
    };
  }

  const items: Record<string, Record<string, unknown>> = {};
  for (const r of db
    .prepare(
      `SELECT i.id, i.space_id, i.type, i.title, i.description, i.status_id, i.priority,
              i.waiting_on, i.waiting_note, i.agent_ref, i.repeat_rule_json, i.cycle_id,
              i.label_ids_json, i.blocked_by_ids_json, i.scheduled_for, i.due_at,
              i.estimated_minutes, i.day_slot, i.parent_id, i.position, i.sibling_position,
              i.fields_json, i.meta_json, i.source, i.external_ref, i.completed_at, i.archived_at
       FROM items i
       LEFT JOIN spaces s ON s.id = i.space_id
       WHERE i.deleted_at IS NULL AND (i.space_id IS NULL OR s.deleted_at IS NULL)
       ORDER BY i.id ASC`,
    )
    .all() as Array<Record<string, unknown>>) {
    items[String(r.id)] = {
      id: r.id,
      spaceId: r.space_id,
      type: r.type,
      title: r.title,
      description: r.description,
      statusId: r.status_id,
      priority: r.priority,
      waitingOn: r.waiting_on,
      waitingNote: r.waiting_note,
      agentRef: r.agent_ref,
      repeatRule: parseJson(r.repeat_rule_json as string | null),
      cycleId: r.cycle_id,
      labelIds: parseJson(r.label_ids_json as string),
      blockedByIds: parseJson(r.blocked_by_ids_json as string),
      scheduledFor: r.scheduled_for,
      dueAt: r.due_at,
      estimatedMinutes: r.estimated_minutes,
      daySlot: r.day_slot,
      parentId: r.parent_id,
      position: r.position,
      siblingPosition: r.sibling_position,
      fields: parseJson(r.fields_json as string),
      meta: parseJson(r.meta_json as string),
      source: r.source,
      externalRef: r.external_ref,
      completedAt: r.completed_at,
      archivedAt: r.archived_at,
    };
  }

  const trashedItems: Record<string, TrashedItemSnap> = {};
  for (const r of db
    .prepare(
      `SELECT id, space_id, status_id, completed_at, parent_id, archived_at
       FROM items WHERE deleted_at IS NOT NULL ORDER BY id ASC`,
    )
    .all() as Array<{
    id: string;
    space_id: string | null;
    status_id: string | null;
    completed_at: string | null;
    parent_id: string | null;
    archived_at: string | null;
  }>) {
    trashedItems[r.id] = {
      id: r.id,
      spaceId: r.space_id,
      statusId: r.status_id,
      completedAt: r.completed_at,
      parentId: r.parent_id,
      archivedAt: r.archived_at,
    };
  }

  const pages: Record<string, Record<string, unknown>> = {};
  for (const r of db
    .prepare(
      `SELECT p.id, p.space_id, p.kind, p.date_key, p.title, p.content_md, p.linked_item_id
       FROM pages p
       LEFT JOIN spaces s ON s.id = p.space_id
       WHERE p.deleted_at IS NULL AND (p.space_id IS NULL OR s.deleted_at IS NULL)
       ORDER BY p.id ASC`,
    )
    .all() as Array<Record<string, unknown>>) {
    pages[String(r.id)] = {
      id: r.id,
      spaceId: r.space_id,
      kind: r.kind,
      dateKey: r.date_key,
      title: r.title,
      contentMd: r.content_md,
      linkedItemId: r.linked_item_id,
    };
  }

  const trashedPages: Record<string, TrashedPageSnap> = {};
  for (const r of db
    .prepare(
      `SELECT id, space_id, linked_item_id
       FROM pages WHERE deleted_at IS NOT NULL ORDER BY id ASC`,
    )
    .all() as Array<{ id: string; space_id: string | null; linked_item_id: string | null }>) {
    trashedPages[r.id] = {
      id: r.id,
      spaceId: r.space_id,
      linkedItemId: r.linked_item_id,
    };
  }

  const habits: Record<string, Record<string, unknown>> = {};
  for (const r of db
    .prepare(
      `SELECT h.id, h.space_id, h.title, h.description, h.cadence, h.target_per_week,
              h.target_history_json, h.position, h.breaks_json, h.daily_target, h.unit,
              h.color, h.archived_at
       FROM habits h
       LEFT JOIN spaces s ON s.id = h.space_id
       WHERE h.deleted_at IS NULL AND (h.space_id IS NULL OR s.deleted_at IS NULL)
       ORDER BY h.id ASC`,
    )
    .all() as Array<Record<string, unknown>>) {
    habits[String(r.id)] = {
      id: r.id,
      spaceId: r.space_id,
      title: r.title,
      description: r.description,
      cadence: r.cadence,
      targetPerWeek: r.target_per_week,
      targetHistory: JSON.parse(String(r.target_history_json ?? "[]")),
      position: r.position,
      breaks: JSON.parse(String(r.breaks_json ?? "[]")),
      dailyTarget: r.daily_target,
      unit: r.unit,
      color: r.color,
      archivedAt: r.archived_at,
    };
  }

  const habitEntries: Record<string, Record<string, unknown>> = {};
  for (const r of db
    .prepare(
      `SELECT he.habit_id, he.date_key, he.completed, he.value, he.note
       FROM habit_entries he
       JOIN habits h ON h.id = he.habit_id
       LEFT JOIN spaces s ON s.id = h.space_id
       WHERE h.deleted_at IS NULL AND (h.space_id IS NULL OR s.deleted_at IS NULL)
       ORDER BY he.habit_id ASC, he.date_key ASC`,
    )
    .all() as Array<Record<string, unknown>>) {
    habitEntries[`${r.habit_id}:${r.date_key}`] = {
      habitId: r.habit_id,
      dateKey: r.date_key,
      completed: Boolean(r.completed),
      value: r.value,
      note: r.note,
    };
  }

  const comments: Record<string, Record<string, unknown>> = {};
  for (const r of db
    .prepare(
      `SELECT c.id, c.item_id, c.actor_type, c.actor_id, c.kind, c.body, c.thread_id, c.edited_at
       FROM item_comments c
       JOIN items i ON i.id = c.item_id
       LEFT JOIN spaces s ON s.id = i.space_id
       WHERE c.deleted_at IS NULL AND i.deleted_at IS NULL
         AND (i.space_id IS NULL OR s.deleted_at IS NULL)
       ORDER BY c.id ASC`,
    )
    .all() as Array<Record<string, unknown>>) {
    comments[String(r.id)] = {
      id: r.id,
      itemId: r.item_id,
      actorType: r.actor_type,
      actorId: r.actor_id,
      kind: r.kind,
      body: r.body,
      threadId: r.thread_id,
      editedAt: r.edited_at,
    };
  }

  const focusSessions: Record<string, Record<string, unknown>> = {};
  for (const r of db
    .prepare(
      `SELECT f.id, f.space_id, f.item_id, f.label, f.planned_minutes, f.actual_minutes, f.status,
              f.date_key, f.started_at, f.ended_at, f.paused_at, f.paused_ms, f.checked_in_at, f.note
       FROM focus_sessions f
       LEFT JOIN spaces s ON s.id = f.space_id
       WHERE f.deleted_at IS NULL AND (f.space_id IS NULL OR s.deleted_at IS NULL)
       ORDER BY f.id ASC`,
    )
    .all() as Array<Record<string, unknown>>) {
    focusSessions[String(r.id)] = {
      id: r.id,
      spaceId: r.space_id,
      itemId: r.item_id,
      label: r.label,
      plannedMinutes: r.planned_minutes,
      actualMinutes: r.actual_minutes,
      status: r.status,
      dateKey: r.date_key,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      pausedAt: r.paused_at,
      pausedMs: r.paused_ms,
      checkedInAt: r.checked_in_at,
      note: r.note,
    };
  }

  return {
    spaces,
    statuses,
    fieldDefinitions,
    labels,
    cycles,
    items,
    trashedItems,
    pages,
    trashedPages,
    habits,
    habitEntries,
    comments,
    focusSessions,
    todayOrder: normalizeAppState(core, "today_order") ?? {},
    pinnedEntries: normalizeAppState(core, "pinned_entries") ?? [],
  };
}

function assertSnapshotsEqual(actual: DbSnapshot, expected: DbSnapshot, context: string): void {
  const activeKeys: Array<keyof Omit<DbSnapshot, "trashedItems" | "trashedPages">> = [
    "spaces",
    "statuses",
    "fieldDefinitions",
    "labels",
    "cycles",
    "items",
    "pages",
    "habits",
    "habitEntries",
    "comments",
    "focusSessions",
    "todayOrder",
    "pinnedEntries",
  ];
  for (const key of activeKeys) {
    expect(actual[key], `${context} mismatch in ${key}`).toEqual(expected[key]);
  }
  // Every item or page that was ALREADY in Trash at the reference step must match its exact
  // Trash state (ignoring rows created at later steps whose creation was soft-deleted by Undo).
  for (const [id, expectedTrash] of Object.entries(expected.trashedItems)) {
    expect(actual.trashedItems[id], `${context} trashed item ${id} changed`).toEqual(expectedTrash);
  }
  for (const [id, expectedPage] of Object.entries(expected.trashedPages)) {
    expect(actual.trashedPages[id], `${context} trashed page ${id} changed`).toEqual(expectedPage);
  }
}

function assertInvariants(
  core: B4WorkCore,
  context: string,
  options: {
    allowSoftDeletedCycleRef?: boolean;
    /** Items already known to have been completed while their Space had no "done" status. */
    knownCompletedWithoutDoneIds?: Set<string>;
  } = {},
): void {
  const db = core.conn.db;

  // 1. SQLite foreign key integrity
  const fkErrors = db.prepare("PRAGMA foreign_key_check").all();
  expect(fkErrors, `${context}: foreign_key_check failed`).toEqual([]);

  // 2. Active Spaces & statuses invariants (including core:26 Space ordering)
  const activeSpaceRows = db
    .prepare("SELECT id, position, archived_at FROM spaces WHERE deleted_at IS NULL")
    .all() as Array<{ id: string; position: number; archived_at: string | null }>;
  const activeSpaceIds = new Set(activeSpaceRows.map((r) => r.id));
  for (const sp of activeSpaceRows) {
    expect(
      Number.isInteger(sp.position) && sp.position >= 0,
      `${context}: Space ${sp.id} has invalid position ${sp.position}`,
    ).toBe(true);
  }
  const allStatuses = db
    .prepare('SELECT id, space_id, "group", is_default FROM statuses')
    .all() as Array<{ id: string; space_id: string; group: StatusGroup; is_default: number }>;
  const statusById = new Map(allStatuses.map((s) => [s.id, s]));
  const statusesBySpace = new Map<string, typeof allStatuses>();
  for (const st of allStatuses) {
    const list = statusesBySpace.get(st.space_id) ?? [];
    list.push(st);
    statusesBySpace.set(st.space_id, list);
  }

  for (const spaceId of activeSpaceIds) {
    const list = statusesBySpace.get(spaceId) ?? [];
    const open = list.filter((s) => isOpenGroup(s.group));
    const defaults = list.filter((s) => s.is_default === 1);
    expect(open.length, `${context}: Space ${spaceId} has no open status`).toBeGreaterThanOrEqual(
      1,
    );
    expect(defaults.length, `${context}: Space ${spaceId} default status count`).toBe(1);
    expect(
      isOpenGroup(defaults[0]?.group as StatusGroup),
      `${context}: Space ${spaceId} default status is not open`,
    ).toBe(true);
  }

  // 3. Labels & Cycles lookup
  const activeLabels = new Map(
    (
      db.prepare("SELECT id, space_id FROM labels WHERE deleted_at IS NULL").all() as Array<{
        id: string;
        space_id: string | null;
      }>
    ).map((l) => [l.id, l.space_id]),
  );
  const allCycles = new Map(
    (
      db.prepare("SELECT id, space_id, deleted_at FROM cycles").all() as Array<{
        id: string;
        space_id: string;
        deleted_at: string | null;
      }>
    ).map((c) => [c.id, c]),
  );

  // 4. Items invariants (active rows in active Spaces or No Space)
  const nonDeletedItems = db
    .prepare(
      `SELECT id, space_id, status_id, parent_id, sibling_position, cycle_id, label_ids_json,
              blocked_by_ids_json, scheduled_for, waiting_on, completed_at
       FROM items WHERE deleted_at IS NULL`,
    )
    .all() as Array<{
    id: string;
    space_id: string | null;
    status_id: string | null;
    parent_id: string | null;
    sibling_position: string | null;
    cycle_id: string | null;
    label_ids_json: string;
    blocked_by_ids_json: string;
    scheduled_for: string | null;
    waiting_on: string | null;
    completed_at: string | null;
  }>;

  const liveItems = nonDeletedItems.filter(
    (it) => it.space_id === null || activeSpaceIds.has(it.space_id),
  );
  const liveItemById = new Map(liveItems.map((it) => [it.id, it]));
  const nonDeletedById = new Map(nonDeletedItems.map((it) => [it.id, it]));

  for (const it of liveItems) {
    // Status belongs to item's Space & open/done matches completedAt
    if (it.space_id === null) {
      expect(it.status_id, `${context}: No-Space item ${it.id} has status`).toBeNull();
      expect(it.cycle_id, `${context}: No-Space item ${it.id} has cycle`).toBeNull();
    } else {
      const st = it.status_id ? statusById.get(it.status_id) : undefined;
      expect(st, `${context}: Space item ${it.id} missing valid status`).toBeTruthy();
      expect(st?.space_id, `${context}: item ${it.id} status from another Space`).toBe(it.space_id);

      const spaceHasDone = (statusesBySpace.get(it.space_id) ?? []).some((s) => s.group === "done");
      if (it.completed_at === null) {
        expect(st?.group, `${context}: open item ${it.id} sits in done status`).not.toBe("done");
        options.knownCompletedWithoutDoneIds?.delete(it.id);
      } else if (!spaceHasDone) {
        options.knownCompletedWithoutDoneIds?.add(it.id);
      } else if (st?.group === "done") {
        options.knownCompletedWithoutDoneIds?.delete(it.id);
      } else if (!options.knownCompletedWithoutDoneIds?.has(it.id)) {
        expect(st?.group, `${context}: completed item ${it.id} not in done status`).toBe("done");
      }
    }

    // Subtask Space always matches live parent Space & carries a valid sibling_position
    if (it.parent_id !== null) {
      expect(
        typeof it.sibling_position === "string" &&
          it.sibling_position.length > 0 &&
          isValidOrderKey(it.sibling_position),
        `${context}: subtask ${it.id} has invalid sibling_position ${String(it.sibling_position)}`,
      ).toBe(true);
      const parent = liveItemById.get(it.parent_id);
      if (parent) {
        expect(
          it.space_id,
          `${context}: subtask ${it.id} Space (${it.space_id}) != parent ${parent.id} Space (${parent.space_id})`,
        ).toBe(parent.space_id);
      }
    }

    // No parent cycles
    const seenParents = new Set<string>([it.id]);
    let pCursor = it.parent_id;
    while (pCursor !== null) {
      expect(seenParents.has(pCursor), `${context}: parent cycle involving ${it.id}`).toBe(false);
      seenParents.add(pCursor);
      pCursor = nonDeletedById.get(pCursor)?.parent_id ?? null;
    }

    // No cross-Space or deleted labels on active items
    const labelIds = JSON.parse(it.label_ids_json) as string[];
    for (const lid of labelIds) {
      expect(activeLabels.has(lid), `${context}: item ${it.id} has deleted label ${lid}`).toBe(
        true,
      );
      const lblSpace = activeLabels.get(lid);
      expect(
        lblSpace === null || lblSpace === it.space_id,
        `${context}: item ${it.id} has label ${lid} from another Space`,
      ).toBe(true);
    }

    // Cycle belongs to item's Space
    if (it.cycle_id !== null) {
      const cyc = allCycles.get(it.cycle_id);
      expect(cyc?.space_id, `${context}: item ${it.id} cycle from another Space`).toBe(it.space_id);
      if (!options.allowSoftDeletedCycleRef) {
        expect(cyc?.deleted_at, `${context}: item ${it.id} points at deleted cycle`).toBeNull();
      }
    }

    // scheduledFor and waitingOn="date" are mutually exclusive
    expect(
      it.scheduled_for !== null && it.waiting_on === "date",
      `${context}: item ${it.id} has both scheduledFor and waitingOn=date`,
    ).toBe(false);
  }

  // No dependency/blocker cycles across non-deleted items
  const visitState = new Map<string, 1 | 2>(); // 1 = visiting, 2 = done
  const dfsBlockers = (id: string) => {
    visitState.set(id, 1);
    const row = nonDeletedById.get(id);
    if (row) {
      const blockers = JSON.parse(row.blocked_by_ids_json) as string[];
      for (const bid of blockers) {
        const st = visitState.get(bid);
        expect(st, `${context}: blocker cycle involving ${id} -> ${bid}`).not.toBe(1);
        if (st === undefined && nonDeletedById.has(bid)) {
          dfsBlockers(bid);
        }
      }
    }
    visitState.set(id, 2);
  };
  for (const row of nonDeletedItems) {
    if (!visitState.has(row.id)) dfsBlockers(row.id);
  }

  // 5. Cycles invariants (endDate >= startDate, status <-> finishedSummary consistency)
  const liveCycles = db
    .prepare(
      `SELECT c.id, c.start_date, c.end_date, c.status, c.finished_summary_json
       FROM cycles c
       JOIN spaces s ON s.id = c.space_id
       WHERE c.deleted_at IS NULL AND s.deleted_at IS NULL`,
    )
    .all() as Array<{
    id: string;
    start_date: string;
    end_date: string;
    status: string;
    finished_summary_json: string | null;
  }>;
  for (const cyc of liveCycles) {
    expect(cyc.end_date >= cyc.start_date, `${context}: cycle ${cyc.id} inverted dates`).toBe(true);
    if (cyc.status !== "completed") {
      expect(
        cyc.finished_summary_json,
        `${context}: non-completed cycle ${cyc.id} has finishedSummary`,
      ).toBeNull();
    }
  }

  // 6. Active habits invariants (valid order keys, dailyTarget <-> unit, valid breaks)
  const liveHabits = db
    .prepare(
      `SELECT h.id, h.position, h.daily_target, h.unit, h.breaks_json
       FROM habits h
       LEFT JOIN spaces s ON s.id = h.space_id
       WHERE h.deleted_at IS NULL AND (h.space_id IS NULL OR s.deleted_at IS NULL)`,
    )
    .all() as Array<{
    id: string;
    position: string;
    daily_target: number | null;
    unit: string;
    breaks_json: string;
  }>;
  for (const h of liveHabits) {
    expect(
      typeof h.position === "string" && h.position.length > 0 && isValidOrderKey(h.position),
      `${context}: habit ${h.id} has invalid position "${h.position}"`,
    ).toBe(true);
    if (h.daily_target === null) {
      expect(h.unit, `${context}: boolean habit ${h.id} has non-empty unit`).toBe("");
    } else {
      expect(h.daily_target, `${context}: numeric habit ${h.id} dailyTarget <= 0`).toBeGreaterThan(
        0,
      );
    }
    const breaks = JSON.parse(h.breaks_json) as Array<{ from: string; to: string | null }>;
    for (const brk of breaks) {
      if (brk.to !== null) {
        expect(brk.to >= brk.from, `${context}: habit ${h.id} break inverted`).toBe(true);
      }
    }
  }

  // 7. Focus session status / pausedAt / endedAt consistency & at most one active session
  const liveFocus = db
    .prepare(
      `SELECT id, status, planned_minutes, actual_minutes, ended_at, paused_at, paused_ms
       FROM focus_sessions WHERE deleted_at IS NULL`,
    )
    .all() as Array<{
    id: string;
    status: string;
    planned_minutes: number | null;
    actual_minutes: number;
    ended_at: string | null;
    paused_at: string | null;
    paused_ms: number;
  }>;
  let activeFocusCount = 0;
  for (const f of liveFocus) {
    expect(f.paused_ms, `${context}: focus ${f.id} negative pausedMs`).toBeGreaterThanOrEqual(0);
    expect(
      f.actual_minutes,
      `${context}: focus ${f.id} negative actualMinutes`,
    ).toBeGreaterThanOrEqual(0);
    if (f.status === "running") {
      activeFocusCount += 1;
      expect(f.paused_at, `${context}: running focus ${f.id} has pausedAt`).toBeNull();
      expect(f.ended_at, `${context}: running focus ${f.id} has endedAt`).toBeNull();
    } else if (f.status === "paused") {
      activeFocusCount += 1;
      expect(f.paused_at, `${context}: paused focus ${f.id} missing pausedAt`).not.toBeNull();
      expect(f.ended_at, `${context}: paused focus ${f.id} has endedAt`).toBeNull();
    } else if (f.status === "completed" || f.status === "canceled") {
      expect(f.paused_at, `${context}: ended focus ${f.id} has pausedAt`).toBeNull();
      expect(f.ended_at, `${context}: ended focus ${f.id} missing endedAt`).not.toBeNull();
    }
  }
  expect(activeFocusCount, `${context}: multiple active focus sessions`).toBeLessThanOrEqual(1);
}

// ---------------------------------------------------------------------------
// Random Mutation Generator (one entry per kind of change)
// ---------------------------------------------------------------------------

interface GeneratorState {
  counter: number;
  knownSpaceIds: string[];
  knownItemIds: string[];
  knownPageIds: string[];
  knownHabitIds: string[];
  knownCycleIds: string[];
  advanceMs: (ms: number) => void;
}

interface RandomAction {
  name: string;
  weight: number;
  run: (core: B4WorkCore, rng: Rng, state: GeneratorState) => string | null;
}

const TEMPLATES: readonly SpaceTemplate[] = ["project", "life_area", "habits", "blank"];
const PRIORITIES: readonly Item["priority"][] = ["none", "low", "medium", "high", "urgent"];
const STATUS_GROUPS: readonly StatusGroup[] = [
  "backlog",
  "todo",
  "in_progress",
  "done",
  "canceled",
];
const DATES = [
  "2026-12-20",
  "2026-12-22",
  "2026-12-24",
  "2026-12-26",
  "2026-12-28",
  "2027-01-02",
] as const;
const COLORS = ["#6366f1", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899"] as const;

function nextTag(state: GeneratorState): number {
  state.counter += 1;
  return state.counter;
}

function getActiveItems(core: B4WorkCore): Item[] {
  return core.listItems({ includeArchived: true, limit: 500 });
}

function getActivePages(core: B4WorkCore): Page[] {
  return core.listPages({ limit: 200 });
}

function getActiveCycles(core: B4WorkCore, spaceId: string) {
  return core.listCycles({ spaceId, includeCompleted: true });
}

function getActiveLabelsForSpace(core: B4WorkCore, spaceId: string | null): Label[] {
  return core.listLabels({ spaceId, includeGlobal: true });
}

function latestEventSeq(core: B4WorkCore): number {
  const row = core.conn.db.prepare("SELECT MAX(seq) AS seq FROM event_log").get() as {
    seq: number | null;
  };
  return row.seq ?? 0;
}

const RANDOM_ACTIONS: readonly RandomAction[] = [
  // --- Spaces ---
  {
    name: "space.create",
    weight: 4,
    run(core, rng, state) {
      if (core.listSpaces().length >= 4) return null;
      const n = nextTag(state);
      const sp = core.createSpace({
        name: `Space ${n}`,
        template: rng.pick(TEMPLATES),
        color: rng.pick(COLORS),
      });
      state.knownSpaceIds.push(sp.space.id);
      return `createSpace(${sp.space.name})`;
    },
  },
  {
    name: "space.update",
    weight: 2,
    run(core, rng, state) {
      const spaces = core.listSpaces();
      if (spaces.length === 0) return null;
      const sp = rng.pick(spaces);
      const n = nextTag(state);
      core.updateSpace(sp.id, { name: `Space ${n}`, color: rng.pick(COLORS) });
      return `updateSpace(${sp.id.slice(0, 6)})`;
    },
  },
  {
    name: "space.toggleArchive",
    weight: 2,
    run(core, rng) {
      const spaces = core.listSpaces({ includeArchived: true });
      if (spaces.length === 0) return null;
      const activeSpaces = spaces.filter((s) => s.archivedAt === null);
      const sp = rng.pick(spaces);
      if (sp.archivedAt === null && activeSpaces.length <= 1) return null;
      const nextArchivedAt = sp.archivedAt === null ? core.nowIso() : null;
      core.updateSpace(sp.id, { archivedAt: nextArchivedAt });
      return `${nextArchivedAt ? "archiveSpace" : "unarchiveSpace"}(${sp.name})`;
    },
  },
  {
    name: "space.reorder",
    weight: 2,
    run(core, rng) {
      const spaces = core.listSpaces({ includeArchived: false });
      if (spaces.length < 2) return null;
      const ids = spaces.map((s) => s.id);
      const nextIds = rng.bool(0.5) ? [...ids].reverse() : [...ids.slice(1), ids[0] as string];
      core.reorderSpaces({ spaceIds: nextIds, movedSpaceId: nextIds[0] });
      return `reorderSpaces(${nextIds.length})`;
    },
  },
  {
    name: "space.delete",
    weight: 1,
    run(core, rng) {
      const spaces = core.listSpaces();
      if (spaces.length <= 1) return null;
      const sp = rng.pick(spaces);
      core.deleteSpace(sp.id);
      return `deleteSpace(${sp.name})`;
    },
  },
  {
    name: "space.restore",
    weight: 2,
    run(core, rng) {
      const trashed = core.listTrash({ entityType: "space", limit: 20 });
      if (trashed.length === 0) return null;
      const entry = rng.pick(trashed);
      core.restoreFromTrash({ entityType: "space", id: entry.id });
      return `restoreSpace(${entry.title})`;
    },
  },

  // --- Statuses ---
  {
    name: "status.create",
    weight: 4,
    run(core, rng, state) {
      const spaces = core.listSpaces();
      if (spaces.length === 0) return null;
      const sp = rng.pick(spaces);
      if (core.listStatuses(sp.id).length >= 8) return null;
      const group = rng.pick(STATUS_GROUPS);
      const isDefault = isOpenGroup(group) && rng.bool(0.25);
      const n = nextTag(state);
      const st = core.createStatus({
        spaceId: sp.id,
        name: `Stage ${n}`,
        group,
        isDefault,
      });
      return `createStatus(${st.name},${group},default=${isDefault})`;
    },
  },
  {
    name: "status.update",
    weight: 4,
    run(core, rng, state) {
      const spaces = core.listSpaces();
      if (spaces.length === 0) return null;
      const sp = rng.pick(spaces);
      const statuses = core.listStatuses(sp.id);
      if (statuses.length === 0) return null;
      const st = rng.pick(statuses);
      const mode = rng.int(4);
      if (mode === 0) {
        const n = nextTag(state);
        core.updateStatus(st.id, { name: `Stage ${n}`, color: rng.pick(COLORS) });
        return `updateStatus(rename:${st.name})`;
      }
      if (mode === 1) {
        const pos = rng.int(statuses.length);
        core.updateStatus(st.id, { position: pos });
        return `updateStatus(move:${st.name}->${pos})`;
      }
      if (mode === 2 && isOpenGroup(st.group) && !st.isDefault) {
        core.updateStatus(st.id, { isDefault: true });
        return `updateStatus(default:${st.name})`;
      }
      const nextGroup = rng.pick(STATUS_GROUPS);
      core.updateStatus(st.id, { group: nextGroup });
      return `updateStatus(group:${st.name}->${nextGroup})`;
    },
  },
  {
    name: "status.delete",
    weight: 5,
    run(core, rng) {
      const spaces = core.listSpaces();
      if (spaces.length === 0) return null;
      const sp = rng.pick(spaces);
      const statuses = core.listStatuses(sp.id);
      if (statuses.length <= 2) return null;
      const st = rng.pick(statuses);
      const others = statuses.filter((o) => o.id !== st.id);
      const fallback = rng.bool(0.75) ? rng.pick(others) : null;
      core.deleteStatus(st.id, fallback?.id ?? null);
      return `deleteStatus(${st.name}->${fallback?.name ?? "auto"})`;
    },
  },

  // --- Custom fields ---
  {
    name: "field.create",
    weight: 2,
    run(core, rng, state) {
      const spaces = core.listSpaces();
      if (spaces.length === 0) return null;
      const sp = rng.pick(spaces);
      if (core.listFieldDefinitions(sp.id).length >= 4) return null;
      const n = nextTag(state);
      const type = rng.pick(["text", "number", "checkbox"] as const);
      const fd = core.createFieldDefinition({ spaceId: sp.id, label: `Field ${n}`, type });
      return `createField(${fd.label})`;
    },
  },
  {
    name: "field.update",
    weight: 1,
    run(core, rng, state) {
      const spaces = core.listSpaces();
      if (spaces.length === 0) return null;
      const sp = rng.pick(spaces);
      const defs = core.listFieldDefinitions(sp.id);
      if (defs.length === 0) return null;
      const fd = rng.pick(defs);
      const n = nextTag(state);
      core.updateFieldDefinition(fd.id, { label: `Field ${n}`, position: rng.int(defs.length) });
      return `updateField(${fd.label})`;
    },
  },
  {
    name: "field.delete",
    weight: 1,
    run(core, rng) {
      const spaces = core.listSpaces();
      if (spaces.length === 0) return null;
      const sp = rng.pick(spaces);
      const defs = core.listFieldDefinitions(sp.id);
      if (defs.length === 0) return null;
      const fd = rng.pick(defs);
      core.deleteFieldDefinition(fd.id);
      return `deleteField(${fd.label})`;
    },
  },

  // --- Labels ---
  {
    name: "label.create",
    weight: 3,
    run(core, rng, state) {
      const spaces = core.listSpaces();
      const spaceId = spaces.length > 0 && rng.bool(0.7) ? rng.pick(spaces).id : null;
      const n = nextTag(state);
      const lbl = core.createLabel({ spaceId, name: `tag-${n}`, color: rng.pick(COLORS) });
      return `createLabel(${lbl.name})`;
    },
  },
  {
    name: "label.update",
    weight: 1,
    run(core, rng, state) {
      const labels = core.listLabels({ includeGlobal: true });
      if (labels.length === 0) return null;
      const lbl = rng.pick(labels);
      const n = nextTag(state);
      core.updateLabel(lbl.id, { name: `tag-${n}`, color: rng.pick(COLORS) });
      return `updateLabel(${lbl.name})`;
    },
  },
  {
    name: "label.delete",
    weight: 2,
    run(core, rng) {
      const labels = core.listLabels({ includeGlobal: true });
      if (labels.length === 0) return null;
      const lbl = rng.pick(labels);
      core.deleteLabel(lbl.id);
      return `deleteLabel(${lbl.name})`;
    },
  },
  {
    name: "label.promote",
    weight: 1,
    run(core, rng) {
      const scoped = core.listLabels({ includeGlobal: true }).filter((l) => l.spaceId !== null);
      if (scoped.length === 0) return null;
      const lbl = rng.pick(scoped);
      core.promoteLabel(lbl.id);
      return `promoteLabel(${lbl.name})`;
    },
  },
  {
    name: "label.merge",
    weight: 1,
    run(core, rng) {
      const labels = core.listLabels({ includeGlobal: true });
      if (labels.length < 2) return null;
      const target = rng.pick(labels);
      const candidates = labels.filter(
        (l) => l.id !== target.id && (target.spaceId === null || l.spaceId === target.spaceId),
      );
      if (candidates.length === 0) return null;
      const source = rng.pick(candidates);
      core.mergeLabels({ targetId: target.id, sourceIds: [source.id] });
      return `mergeLabels(${source.name}->${target.name})`;
    },
  },

  // --- Cycles ---
  {
    name: "cycle.create",
    weight: 2,
    run(core, rng, state) {
      const spaces = core.listSpaces();
      if (spaces.length === 0) return null;
      const sp = rng.pick(spaces);
      const n = nextTag(state);
      const cyc = core.createCycle({
        spaceId: sp.id,
        name: `Sprint ${n}`,
        startDate: "2026-12-20",
        endDate: "2026-12-30",
      });
      state.knownCycleIds.push(cyc.id);
      return `createCycle(${cyc.name})`;
    },
  },
  {
    name: "cycle.finish",
    weight: 1,
    run(core, rng) {
      const spaces = core.listSpaces();
      if (spaces.length === 0) return null;
      const sp = rng.pick(spaces);
      const openCycles = getActiveCycles(core, sp.id).filter((c) => c.status !== "completed");
      if (openCycles.length === 0) return null;
      const cyc = rng.pick(openCycles);
      core.finishCycle(cyc.id, rng.bool(0.5) ? { moveOpenItemsTo: null } : {});
      return `finishCycle(${cyc.name})`;
    },
  },
  {
    name: "cycle.delete",
    weight: 1,
    run(core, rng) {
      const spaces = core.listSpaces();
      if (spaces.length === 0) return null;
      const sp = rng.pick(spaces);
      const cycles = getActiveCycles(core, sp.id);
      if (cycles.length === 0) return null;
      const cyc = rng.pick(cycles);
      core.deleteCycle(cyc.id);
      return `deleteCycle(${cyc.name})`;
    },
  },
  {
    name: "cycle.restore",
    weight: 1,
    run(core, rng) {
      const trashed = core.listTrash({ entityType: "cycle", limit: 20 });
      if (trashed.length === 0) return null;
      const entry = rng.pick(trashed);
      core.restoreFromTrash({ entityType: "cycle", id: entry.id });
      return `restoreCycle(${entry.title})`;
    },
  },

  // --- Items & Subtasks ---
  {
    name: "item.create",
    weight: 10,
    run(core, rng, state) {
      const spaces = core.listSpaces({ includeArchived: false });
      if (spaces.length === 0) return null;
      const defaultSpaceId = core.peekDefaultSpaceId();
      const useDefault = Boolean(defaultSpaceId) && rng.bool(0.25);
      const spaceId = useDefault ? (defaultSpaceId as string) : rng.pick(spaces).id;
      const statuses = spaceId ? core.listStatuses(spaceId) : [];
      const statusId = statuses.length > 0 && rng.bool(0.6) ? rng.pick(statuses).id : undefined;
      const availLabels = getActiveLabelsForSpace(core, spaceId);
      const labelIds =
        availLabels.length > 0 && rng.bool(0.3) ? [rng.pick(availLabels).id] : undefined;
      const availCycles = spaceId ? getActiveCycles(core, spaceId) : [];
      const cycleId =
        availCycles.length > 0 && rng.bool(0.25) ? rng.pick(availCycles).id : undefined;
      const scheduledFor = rng.bool(0.35) ? rng.pick(DATES) : undefined;
      const waitingOn =
        !scheduledFor && rng.bool(0.25)
          ? rng.pick(["me", "agent", "other", "date"] as const)
          : undefined;
      const repeatRule =
        rng.bool(0.15) && scheduledFor
          ? {
              frequency: rng.pick(["daily", "weekly"] as const),
              interval: 1,
              from: "scheduled" as const,
            }
          : undefined;
      const n = nextTag(state);
      const item = core.createItem({
        spaceId,
        title: `Task ${n}`,
        statusId,
        priority: rng.pick(PRIORITIES),
        labelIds,
        cycleId,
        scheduledFor,
        waitingOn,
        repeatRule,
      });
      state.knownItemIds.push(item.id);
      return `createItem(${item.title},space=${spaceId?.slice(0, 6) ?? "none"})`;
    },
  },
  {
    name: "item.createSubtask",
    weight: 6,
    run(core, rng, state) {
      const items = getActiveItems(core).filter((i) => i.archivedAt === null);
      if (items.length === 0) return null;
      const parent = rng.pick(items);
      const statuses = parent.spaceId ? core.listStatuses(parent.spaceId) : [];
      const statusId = statuses.length > 0 && rng.bool(0.4) ? rng.pick(statuses).id : undefined;
      const n = nextTag(state);
      const sub = core.createItem({
        parentId: parent.id,
        title: `Sub ${n}`,
        statusId,
      });
      state.knownItemIds.push(sub.id);
      return `createSubtask(${sub.title}->${parent.title})`;
    },
  },
  {
    name: "item.update",
    weight: 8,
    run(core, rng, state) {
      const items = getActiveItems(core);
      if (items.length === 0) return null;
      const it = rng.pick(items);
      const mode = rng.int(7);
      if (mode === 0) {
        const n = nextTag(state);
        core.updateItem(it.id, {
          title: `Task ${n}`,
          description: `Notes ${n}`,
          priority: rng.pick(PRIORITIES),
        });
        return `updateItem(meta:${it.title})`;
      }
      if (mode === 1) {
        const scheduledFor = rng.bool(0.6) ? rng.pick(DATES) : null;
        const dueAt = rng.bool(0.4) ? rng.pick(DATES) : null;
        core.updateItem(it.id, { scheduledFor, dueAt });
        return `updateItem(dates:${it.title})`;
      }
      if (mode === 2) {
        const waitingOn = rng.pick(["me", "agent", "other", "date", null] as const);
        core.updateItem(it.id, {
          waitingOn,
          waitingNote: waitingOn ? "Waiting detail" : null,
        });
        return `updateItem(waiting:${it.title}->${waitingOn})`;
      }
      if (mode === 3) {
        const labels = getActiveLabelsForSpace(core, it.spaceId);
        const nextLabels = labels.length > 0 && rng.bool(0.7) ? [rng.pick(labels).id] : [];
        core.updateItem(it.id, { labelIds: nextLabels });
        return `updateItem(labels:${it.title})`;
      }
      if (mode === 4 && it.spaceId) {
        const cycles = getActiveCycles(core, it.spaceId);
        const cycleId = cycles.length > 0 && rng.bool(0.6) ? rng.pick(cycles).id : null;
        core.updateItem(it.id, { cycleId });
        return `updateItem(cycle:${it.title})`;
      }
      if (mode === 5 && it.spaceId) {
        const defs = core.listFieldDefinitions(it.spaceId);
        if (defs.length === 0) return null;
        const fd = rng.pick(defs);
        const val =
          fd.type === "checkbox"
            ? rng.bool()
            : fd.type === "number"
              ? rng.int(100)
              : `v${nextTag(state)}`;
        core.updateItem(it.id, { fields: { [fd.key]: val } });
        return `updateItem(field:${it.title}.${fd.key})`;
      }
      // Blocker link
      const candidates = items.filter((o) => o.id !== it.id && o.archivedAt === null);
      if (candidates.length === 0) return null;
      const nextBlockers = rng.bool(0.7) ? [rng.pick(candidates).id] : [];
      core.updateItem(it.id, { blockedByIds: nextBlockers });
      return `updateItem(blockers:${it.title})`;
    },
  },
  {
    name: "item.changeStatus",
    weight: 6,
    run(core, rng) {
      const items = getActiveItems(core).filter((i) => i.spaceId !== null);
      if (items.length === 0) return null;
      const it = rng.pick(items);
      const statuses = core.listStatuses(it.spaceId as string);
      if (statuses.length === 0) return null;
      const nextSt = rng.pick(statuses);
      core.updateItem(it.id, { statusId: nextSt.id });
      return `changeStatus(${it.title}->${nextSt.name})`;
    },
  },
  {
    name: "item.toggleComplete",
    weight: 8,
    run(core, rng) {
      const items = getActiveItems(core);
      if (items.length === 0) return null;
      const it = rng.pick(items);
      const nextCompletedAt = it.completedAt === null ? core.nowIso() : null;
      core.updateItem(it.id, { completedAt: nextCompletedAt });
      return `${nextCompletedAt ? "complete" : "reopen"}(${it.title})`;
    },
  },
  {
    name: "item.toggleArchive",
    weight: 3,
    run(core, rng) {
      const items = getActiveItems(core);
      if (items.length === 0) return null;
      const it = rng.pick(items);
      const nextArchivedAt = it.archivedAt === null ? core.nowIso() : null;
      core.updateItem(it.id, { archivedAt: nextArchivedAt });
      return `${nextArchivedAt ? "archive" : "unarchive"}(${it.title})`;
    },
  },
  {
    name: "item.moveSpace",
    weight: 6,
    run(core, rng) {
      const items = getActiveItems(core);
      if (items.length === 0) return null;
      const it = rng.pick(items);
      const spaces = core.listSpaces();
      const targets = spaces.map((s) => s.id).filter((sid) => sid !== it.spaceId);
      if (targets.length === 0) return null;
      const dest = rng.pick(targets);
      core.updateItem(it.id, { spaceId: dest });
      return `moveSpace(${it.title}->${dest.slice(0, 6)})`;
    },
  },
  {
    name: "item.reparent",
    weight: 3,
    run(core, rng) {
      const items = getActiveItems(core);
      if (items.length === 0) return null;
      const it = rng.pick(items);
      if (it.parentId !== null && rng.bool(0.5)) {
        core.updateItem(it.id, { parentId: null });
        return `detachSubtask(${it.title})`;
      }
      const sameSpace = items.filter((o) => o.id !== it.id && o.spaceId === it.spaceId);
      if (sameSpace.length === 0) return null;
      const parent = rng.pick(sameSpace);
      core.updateItem(it.id, { parentId: parent.id });
      return `attachSubtask(${it.title}->${parent.title})`;
    },
  },
  {
    name: "item.reorder",
    weight: 2,
    run(core, rng) {
      const allNonDeleted = getActiveItems(core);
      const items = allNonDeleted.filter((i) => i.spaceId !== null && i.archivedAt === null);
      if (items.length === 0) return null;
      const it = rng.pick(items);
      const statuses = core.listStatuses(it.spaceId as string);
      if (statuses.length === 0) return null;
      const st = rng.pick(statuses);
      const col = allNonDeleted
        .filter((o) => o.spaceId === it.spaceId && o.statusId === st.id && o.id !== it.id)
        .sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
      const pos = rng.bool(0.5)
        ? generateOrderKeyBetween(null, col[0]?.position ?? null)
        : generateOrderKeyBetween(col.at(-1)?.position ?? null, null);
      core.reorderItems({ moves: [{ id: it.id, statusId: st.id, position: pos }] });
      return `reorderItem(${it.title}->${st.name})`;
    },
  },
  {
    name: "item.reorderSubtasks",
    weight: 3,
    run(core, rng) {
      const all = getActiveItems(core);
      const byParent = new Map<string, Item[]>();
      for (const it of all) {
        if (!it.parentId) continue;
        const list = byParent.get(it.parentId) ?? [];
        list.push(it);
        byParent.set(it.parentId, list);
      }
      const multiParents = Array.from(byParent.entries()).filter(([, subs]) => subs.length >= 2);
      if (multiParents.length === 0) return null;
      const [, subs] = rng.pick(multiParents);
      const sorted = [...subs].sort((a, b) =>
        (a.siblingPosition ?? "").localeCompare(b.siblingPosition ?? ""),
      );
      const target = rng.pick(sorted);
      const others = sorted.filter((s) => s.id !== target.id);
      const siblingPosition = rng.bool(0.5)
        ? generateOrderKeyBetween(null, others[0]?.siblingPosition ?? null)
        : generateOrderKeyBetween(others.at(-1)?.siblingPosition ?? null, null);
      core.reorderItems({ moves: [{ id: target.id, siblingPosition }] });
      return `reorderSubtasks(${target.title})`;
    },
  },
  {
    name: "item.createPlan",
    weight: 2,
    run(core, rng, state) {
      const spaces = core.listSpaces({ includeArchived: false });
      if (spaces.length === 0) return null;
      const spaceId = rng.pick(spaces).id;
      if (getActiveItems(core).length > 35) return null;
      const n1 = nextTag(state);
      const n2 = nextTag(state);
      const n3 = nextTag(state);
      const plan = core.createItemsPlan({
        items: [
          {
            key: `p${n1}`,
            spaceId,
            title: `Plan ${n1}`,
            priority: rng.pick(PRIORITIES),
            subtasks: [
              { key: `s${n2}`, title: `Step ${n2}` },
              { key: `s${n3}`, title: `Step ${n3}` },
            ],
          },
        ],
      });
      state.knownItemIds.push(...plan.items.map((i) => i.id), ...plan.subtasks.map((s) => s.id));
      return `createItemsPlan(Plan ${n1})`;
    },
  },
  {
    name: "item.archiveDone",
    weight: 2,
    run(core, rng) {
      const spaces = core.listSpaces({ includeArchived: false });
      if (spaces.length === 0) return null;
      const sp = rng.pick(spaces);
      const doneStatuses = core.listStatuses(sp.id).filter((st) => st.group === "done");
      if (doneStatuses.length === 0) return null;
      const st = rng.pick(doneStatuses);
      const res = core.archiveDoneItems({
        spaceId: sp.id,
        statusId: st.id,
        olderThan: "all",
      });
      return res.archivedCount > 0 ? `archiveDoneItems(${sp.name}:${res.archivedCount})` : null;
    },
  },
  {
    name: "item.duplicate",
    weight: 2,
    run(core, rng, state) {
      const items = getActiveItems(core);
      if (items.length === 0 || items.length > 40) return null;
      const it = rng.pick(items);
      const dup = core.duplicateItem({ id: it.id, includeSubtasks: true });
      state.knownItemIds.push(dup.item.id, ...dup.subtasks.map((s) => s.id));
      return `duplicateItem(${it.title})`;
    },
  },
  {
    name: "item.skipOccurrence",
    weight: 2,
    run(core, rng) {
      const repeating = getActiveItems(core).filter(
        (i) => i.repeatRule !== null && i.completedAt === null && i.archivedAt === null,
      );
      if (repeating.length === 0) return null;
      const it = rng.pick(repeating);
      core.skipRecurringOccurrence(it.id);
      return `skipOccurrence(${it.title})`;
    },
  },
  {
    name: "item.bulkUpdate",
    weight: 3,
    run(core, rng) {
      const items = getActiveItems(core);
      if (items.length < 2) return null;
      const count = Math.min(items.length, 2 + rng.int(3));
      const picked: Item[] = [];
      const seen = new Set<string>();
      for (let i = 0; i < count; i += 1) {
        const cand = rng.pick(items);
        if (!seen.has(cand.id)) {
          seen.add(cand.id);
          picked.push(cand);
        }
      }
      const ids = picked.map((p) => p.id);
      const mode = rng.int(3);
      if (mode === 0) {
        core.bulkUpdateItems({ ids, patch: { priority: rng.pick(PRIORITIES) } });
        return `bulkUpdate(priority:${ids.length})`;
      }
      if (mode === 1) {
        const spaces = core.listSpaces();
        if (spaces.length === 0) return null;
        const dest = rng.pick(spaces).id;
        core.bulkUpdateItems({ ids, patch: { spaceId: dest } });
        return `bulkUpdate(space:${ids.length}->${dest.slice(0, 6)})`;
      }
      core.bulkUpdateItems({
        ids,
        patch: { completedAt: rng.bool() ? core.nowIso() : null },
      });
      return `bulkUpdate(complete:${ids.length})`;
    },
  },
  {
    name: "item.delete",
    weight: 6,
    run(core, rng) {
      const items = getActiveItems(core);
      if (items.length === 0) return null;
      const it = rng.pick(items);
      core.deleteItem(it.id);
      return `deleteItem(${it.title})`;
    },
  },
  {
    name: "item.bulkDelete",
    weight: 2,
    run(core, rng) {
      const items = getActiveItems(core);
      if (items.length < 2) return null;
      const a = rng.pick(items);
      const b = rng.pick(items);
      core.bulkDeleteItems({ ids: Array.from(new Set([a.id, b.id])) });
      return `bulkDelete(${a.title},${b.title})`;
    },
  },
  {
    name: "item.restore",
    weight: 4,
    run(core, rng) {
      const trashed = core.listTrash({ entityType: "item", limit: 20 });
      if (trashed.length === 0) return null;
      const entry = rng.pick(trashed);
      core.restoreFromTrash({
        entityType: "item",
        id: entry.id,
        includeParent: rng.bool(0.5),
      });
      return `restoreItem(${entry.title})`;
    },
  },

  // --- Pages (including item-linked pages & delete/restore) ---
  {
    name: "page.create",
    weight: 5,
    run(core, rng, state) {
      const spaces = core.listSpaces({ includeArchived: false });
      const items = getActiveItems(core);
      const linked = items.length > 0 && rng.bool(0.65) ? rng.pick(items) : null;
      if (linked === null && spaces.length === 0) return null;
      const spaceId = linked !== null ? linked.spaceId : rng.pick(spaces).id;
      const n = nextTag(state);
      const existingPages = getActivePages(core);
      const linkTarget =
        existingPages.length > 0 && rng.bool(0.45) ? rng.pick(existingPages) : null;
      const pg = core.createPage({
        spaceId,
        kind: "doc",
        title: `Page ${n}`,
        contentMd: linkTarget
          ? `# Heading ${n}\nSee [[${linkTarget.title}]] for details.`
          : `# Heading ${n}\nBody text ${n}`,
        linkedItemId: linked?.id ?? null,
      });
      state.knownPageIds.push(pg.id);
      return `createPage(${pg.title},linked=${linked?.title ?? "none"})`;
    },
  },
  {
    name: "page.refactor",
    weight: 2,
    run(core, rng, state) {
      const pages = getActivePages(core).filter((p) => p.kind === "doc");
      if (pages.length === 0) return null;
      const pg = rng.pick(pages);
      const n = nextTag(state);
      const res = core.updatePageWithRefactor(pg.id, {
        title: `Renamed Page ${n}`,
        refactorWikiLinks: true,
      });
      return `updatePageWithRefactor(${pg.title}->${res.page.title},refs=${res.refactoredPages + res.refactoredItems + res.refactoredComments})`;
    },
  },
  {
    name: "page.update",
    weight: 3,
    run(core, rng, state) {
      const pages = getActivePages(core);
      if (pages.length === 0) return null;
      const pg = rng.pick(pages);
      const n = nextTag(state);
      const items = getActiveItems(core);
      const patch = rng.bool(0.5)
        ? { title: `Page ${n}`, contentMd: `${pg.contentMd}\nLine ${n}` }
        : {
            linkedItemId: items.length > 0 && rng.bool(0.6) ? rng.pick(items).id : null,
          };
      core.updatePage(pg.id, patch);
      return `updatePage(${pg.title})`;
    },
  },
  {
    name: "page.dailyLog",
    weight: 1,
    run(core, rng, state) {
      const spaces = core.listSpaces({ includeArchived: false });
      if (spaces.length === 0) return null;
      const spaceId = rng.pick(spaces).id;
      const dateKey = rng.pick(DATES);
      const n = nextTag(state);
      core.upsertDailyLog({ spaceId, dateKey, contentMd: `Log entry ${n}` });
      return `dailyLog(${dateKey})`;
    },
  },
  {
    name: "page.delete",
    weight: 4,
    run(core, rng) {
      const pages = getActivePages(core);
      if (pages.length === 0) return null;
      const pg = rng.pick(pages);
      core.deletePage(pg.id);
      return `deletePage(${pg.title})`;
    },
  },
  {
    name: "page.restore",
    weight: 4,
    run(core, rng) {
      const trashed = core.listTrash({ entityType: "page", limit: 20 });
      if (trashed.length === 0) return null;
      const entry = rng.pick(trashed);
      core.restoreFromTrash({ entityType: "page", id: entry.id });
      return `restorePage(${entry.title})`;
    },
  },

  // --- Habits ---
  {
    name: "habit.create",
    weight: 3,
    run(core, rng, state) {
      const spaces = core.listSpaces({ includeArchived: false });
      if (spaces.length === 0) return null;
      const spaceId = rng.pick(spaces).id;
      const n = nextTag(state);
      const numeric = rng.bool(0.45);
      const h = core.createHabit({
        spaceId,
        title: `Habit ${n}`,
        targetPerWeek: 1 + rng.int(7),
        ...(numeric
          ? {
              dailyTarget: rng.pick([10, 20, 30]),
              unit: rng.pick(["pages", "min", "reps"]),
            }
          : {}),
      });
      state.knownHabitIds.push(h.id);
      return `createHabit(${h.title}${numeric ? ",numeric" : ""})`;
    },
  },
  {
    name: "habit.update",
    weight: 2,
    run(core, rng, state) {
      const habits = core.listHabits().map((h) => h.habit);
      if (habits.length === 0) return null;
      const h = rng.pick(habits);
      const n = nextTag(state);
      const mode = rng.int(3);
      if (mode === 0) {
        core.updateHabit(h.id, { title: `Habit ${n}`, targetPerWeek: 1 + rng.int(7) });
        return `updateHabit(${h.title})`;
      }
      if (mode === 1) {
        const enableNumeric = h.dailyTarget === null;
        core.updateHabit(
          h.id,
          enableNumeric
            ? { dailyTarget: rng.pick([15, 25]), unit: rng.pick(["pages", "min"]) }
            : { dailyTarget: null, unit: "" },
        );
        return `updateHabit(${enableNumeric ? "numeric" : "bool"}:${h.title})`;
      }
      core.updateHabit(h.id, {
        dailyTarget: h.dailyTarget !== null ? h.dailyTarget + 5 : 20,
        unit: rng.pick(["pages", "min", "steps"]),
      });
      return `updateHabit(target:${h.title})`;
    },
  },
  {
    name: "habit.reorder",
    weight: 2,
    run(core, rng) {
      const habits = core
        .listHabits()
        .map((h) => h.habit)
        .filter((h) => h.archivedAt === null);
      if (habits.length < 2) return null;
      const ids = habits.map((h) => h.id);
      const nextIds = rng.bool(0.5) ? [...ids].reverse() : [...ids.slice(1), ids[0] as string];
      core.reorderHabits({ ids: nextIds });
      return `reorderHabits(${nextIds.length})`;
    },
  },
  {
    name: "habit.setBreak",
    weight: 2,
    run(core, rng) {
      const habits = core
        .listHabits()
        .map((h) => h.habit)
        .filter((h) => h.archivedAt === null);
      if (habits.length === 0) return null;
      const h = rng.pick(habits);
      const hasOpenOrRecentBreak = h.breaks.length > 0 && rng.bool(0.5);
      if (hasOpenOrRecentBreak) {
        core.setHabitsBreak({ habitIds: [h.id], action: "end" });
        return `endHabitBreak(${h.title})`;
      }
      core.setHabitsBreak({
        habitIds: [h.id],
        action: "start",
        from: "2026-12-22",
        to: rng.bool(0.6) ? "2026-12-28" : null,
      });
      return `startHabitBreak(${h.title})`;
    },
  },
  {
    name: "habit.log",
    weight: 3,
    run(core, rng) {
      const habits = core
        .listHabits()
        .map((h) => h.habit)
        .filter((h) => h.archivedAt === null);
      if (habits.length === 0) return null;
      const h = rng.pick(habits);
      if (h.dailyTarget !== null && rng.bool(0.75)) {
        const value = rng.pick([null, Math.max(1, Math.floor(h.dailyTarget / 2)), h.dailyTarget]);
        core.logHabit({
          habitId: h.id,
          dateKey: rng.pick(DATES),
          value,
          note: rng.bool(0.3) ? "Logged amount" : "",
        });
        return `logHabit(${h.title},val=${value})`;
      }
      core.logHabit({
        habitId: h.id,
        dateKey: rng.pick(DATES),
        completed: rng.bool(0.7),
        note: rng.bool(0.4) ? "Done!" : "",
      });
      return `logHabit(${h.title})`;
    },
  },
  {
    name: "habit.delete",
    weight: 1,
    run(core, rng) {
      const habits = core.listHabits().map((h) => h.habit);
      if (habits.length === 0) return null;
      const h = rng.pick(habits);
      core.deleteHabit(h.id);
      return `deleteHabit(${h.title})`;
    },
  },
  {
    name: "habit.restore",
    weight: 1,
    run(core, rng) {
      const trashed = core.listTrash({ entityType: "habit", limit: 20 });
      if (trashed.length === 0) return null;
      const entry = rng.pick(trashed);
      core.restoreFromTrash({ entityType: "habit", id: entry.id });
      return `restoreHabit(${entry.title})`;
    },
  },

  // --- Comments ---
  {
    name: "comment.create",
    weight: 3,
    run(core, rng, state) {
      const items = getActiveItems(core);
      if (items.length === 0) return null;
      const it = rng.pick(items);
      const n = nextTag(state);
      core.createItemComment({ itemId: it.id, kind: "note", body: `Comment ${n}` });
      return `createComment(${it.title})`;
    },
  },
  {
    name: "comment.updateOrDelete",
    weight: 2,
    run(core, rng, state) {
      const rows = core.conn.db
        .prepare(
          `SELECT c.id, c.item_id FROM item_comments c
           JOIN items i ON i.id = c.item_id
           LEFT JOIN spaces s ON s.id = i.space_id
           WHERE c.deleted_at IS NULL AND i.deleted_at IS NULL
             AND (i.space_id IS NULL OR s.deleted_at IS NULL)
           LIMIT 50`,
        )
        .all() as Array<{ id: string; item_id: string }>;
      if (rows.length === 0) return null;
      const row = rng.pick(rows);
      if (rng.bool(0.5)) {
        const n = nextTag(state);
        core.updateItemComment({ id: row.id, itemId: row.item_id, body: `Edited ${n}` });
        return `updateComment(${row.id.slice(0, 6)})`;
      }
      core.deleteItemComment(row.id, row.item_id);
      return `deleteComment(${row.id.slice(0, 6)})`;
    },
  },

  // --- Focus sessions ---
  {
    name: "focus.step",
    weight: 4,
    run(core, rng, state) {
      const active = core.getActiveFocusSession();
      if (active) {
        if (active.status === "paused") {
          const mode = rng.int(3);
          if (mode === 0) {
            state.advanceMs(60_000);
            core.resumeFocusSession(active.id);
            return "resumeFocus";
          }
          if (mode === 1) {
            core.completeFocusSession({ id: active.id, actualMinutes: 15 });
            return "completePausedFocus";
          }
          core.cancelFocusSession(active.id);
          return "cancelPausedFocus";
        }
        // Running focus session
        if (active.plannedMinutes === null && active.checkedInAt === null && rng.bool(0.45)) {
          state.advanceMs(3 * 60 * 60 * 1000 + 60_000);
          core.checkInFocusSession(active.id);
          return "checkInFocus";
        }
        const mode = rng.int(4);
        if (mode === 0) {
          state.advanceMs(60_000);
          core.pauseFocusSession(active.id);
          return "pauseFocus";
        }
        if (mode === 1 && active.plannedMinutes !== null) {
          core.extendFocusSession({ id: active.id, addMinutes: 5 });
          return "extendFocus";
        }
        if (mode === 2) {
          core.completeFocusSession({ id: active.id, actualMinutes: 15 });
          return "completeFocus";
        }
        core.cancelFocusSession(active.id);
        return "cancelFocus";
      }
      const mode = rng.int(3);
      if (mode === 0) {
        const items = getActiveItems(core).filter((i) => i.archivedAt === null);
        const it = items.length > 0 && rng.bool(0.6) ? rng.pick(items) : null;
        const openEnded = rng.bool(0.45);
        core.startFocusSession({
          plannedMinutes: openEnded ? null : 25,
          label: openEnded ? "Open focus" : "Deep work",
          itemId: it?.id ?? null,
          spaceId: it?.spaceId ?? null,
        });
        return openEnded ? "startOpenFocus" : "startFocus";
      }
      if (mode === 1) {
        const completed = core
          .listFocusSessions({ limit: 20 })
          .filter((s) => s.status === "completed");
        if (completed.length > 0) {
          const sess = rng.pick(completed);
          const n = nextTag(state);
          core.updateFocusSession(sess.id, {
            actualMinutes: 10 + rng.int(50),
            note: `Updated focus note ${n}`,
          });
          return `updateFocus(${sess.id.slice(0, 6)})`;
        }
      }
      core.logManualFocusSession({
        actualMinutes: 20,
        label: "Manual block",
        dateKey: rng.pick(DATES),
      });
      return "logManualFocus";
    },
  },
  {
    name: "focus.delete",
    weight: 1,
    run(core, rng) {
      const sessions = core.listFocusSessions({ limit: 20 });
      if (sessions.length === 0) return null;
      const sess = rng.pick(sessions);
      core.deleteFocusSession(sess.id);
      return `deleteFocus(${sess.id.slice(0, 6)})`;
    },
  },

  // --- Today order & sidebar pins ---
  {
    name: "today.reorder",
    weight: 1,
    run(core, rng) {
      const dateKey = rng.pick(DATES);
      const scheduled = getActiveItems(core).filter(
        (i) => i.scheduledFor === dateKey && i.archivedAt === null,
      );
      if (scheduled.length < 2) return null;
      const first = scheduled[0] as Item;
      const second = scheduled[1] as Item;
      core.reorderTodayItems({
        dateKey,
        moves: [
          { id: second.id, position: "a0" },
          { id: first.id, position: "a1" },
        ],
      });
      return `reorderToday(${dateKey})`;
    },
  },
  {
    name: "pin.toggle",
    weight: 2,
    run(core, rng) {
      const items = getActiveItems(core).filter((i) => i.archivedAt === null);
      const pages = getActivePages(core);
      if (items.length > 0 && (pages.length === 0 || rng.bool(0.6))) {
        const it = rng.pick(items);
        core.togglePin({ entityType: "item", id: it.id });
        return `togglePin(item:${it.title})`;
      }
      if (pages.length > 0) {
        const pg = rng.pick(pages);
        core.togglePin({ entityType: "page", id: pg.id });
        return `togglePin(page:${pg.title})`;
      }
      return null;
    },
  },
];

const TOTAL_WEIGHT = RANDOM_ACTIONS.reduce((sum, a) => sum + a.weight, 0);

function pickAction(rng: Rng): RandomAction {
  let target = rng.int(TOTAL_WEIGHT);
  for (const action of RANDOM_ACTIONS) {
    target -= action.weight;
    if (target < 0) return action;
  }
  return RANDOM_ACTIONS[0] as RandomAction;
}

function createPreparedCore(startMs = Date.UTC(2026, 11, 22, 10, 0, 0)): {
  core: B4WorkCore;
  advanceClock: (ms?: number) => void;
} {
  let currentMs = startMs;
  const core = new B4WorkCore(":memory:", {
    clock: () => {
      currentMs += 1000;
      return new Date(currentMs);
    },
  });
  // Enable optional modules once before step 0 so random runs exercise every domain
  core.setModuleConfig("pages", { globalMode: "enabled" });
  core.setModuleConfig("habits", { globalMode: "enabled" });
  core.setModuleConfig("cycles", { globalMode: "enabled" });
  core.setModuleConfig("custom_fields", { globalMode: "enabled" });
  // Clear setup events from event_log so step 0 is the exact clean undo floor
  core.conn.db.exec("DELETE FROM event_log");
  return {
    core,
    advanceClock: (ms = 1000) => {
      currentMs += ms;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Targeted Regression Tests for All 5 Bugs in Issue #66
// ---------------------------------------------------------------------------

describe("Issue #66 regressions: reopen, status deletion + Trash, page links, subtasks, and History undo", () => {
  it("1. reopens completed items into the Space's default open status (or first open status) when no 'todo' status exists", () => {
    const { core } = createPreparedCore();
    try {
      const { space } = core.createSpace({ name: "Project", template: "project" });
      const byName = (name: string) =>
        core.listStatuses(space.id).find((s) => s.name === name) as Status;

      // Case A: delete "Todo" choosing "In Progress" as fallback -> "In Progress" becomes default open
      core.deleteStatus(byName("Todo").id, byName("In Progress").id);
      expect(core.listStatuses(space.id).find((s) => s.isDefault)?.name).toBe("In Progress");

      const item = core.createItem({ spaceId: space.id, title: "Ship feature" });
      core.updateItem(item.id, { completedAt: core.nowIso() });
      expect(core.getItem(item.id)?.statusId).toBe(byName("Done").id);

      // Reopen -> goes to Space's open default ("In Progress"), NEVER stays in "Done"
      core.updateItem(item.id, { completedAt: null });
      const reopened = core.getItem(item.id);
      expect(reopened?.completedAt).toBeNull();
      expect(reopened?.statusId).toBe(byName("In Progress").id);

      // Move to Backlog, then ⌘Z -> stays open in In Progress (never becomes done again!)
      core.updateItem(item.id, { statusId: byName("Backlog").id });
      core.undoLatestUserAction();
      expect(core.getItem(item.id)?.statusId).toBe(byName("In Progress").id);
      expect(core.getItem(item.id)?.completedAt).toBeNull();

      // Case B: delete "Todo" with auto fallback ("Backlog" becomes default open)
      const { space: sp2 } = core.createSpace({ name: "Project 2", template: "project" });
      const byName2 = (name: string) =>
        core.listStatuses(sp2.id).find((s) => s.name === name) as Status;
      core.deleteStatus(byName2("Todo").id, byName2("Done").id);
      expect(core.listStatuses(sp2.id).find((s) => s.isDefault)?.name).toBe("Backlog");

      const item2 = core.createItem({ spaceId: sp2.id, title: "Write docs" });
      core.updateItem(item2.id, { completedAt: core.nowIso() });
      expect(core.getItem(item2.id)?.statusId).toBe(byName2("Done").id);
      core.updateItem(item2.id, { completedAt: null });
      expect(core.getItem(item2.id)?.statusId).toBe(byName2("Backlog").id);
      expect(core.getItem(item2.id)?.completedAt).toBeNull();
    } finally {
      core.close();
    }
  });

  it("2. preserves exact status & completion of trashed items across status creation/deletion/regrouping + ⌘Z / ⇧⌘Z (all 4 table rows)", () => {
    const { core } = createPreparedCore();
    try {
      const { space } = core.createSpace({ name: "Studio", template: "project" });
      const byName = (name: string) =>
        core.listStatuses(space.id).find((s) => s.name === name) as Status;
      const statusNameOf = (itemId: string) =>
        core.getStatus(core.getItem(itemId)?.statusId ?? "")?.name ?? null;

      // Row 1: Add status "Review", add item in it, ⌘Z twice, ⇧⌘Z twice -> item is in "Review"
      const review = core.createStatus({ spaceId: space.id, name: "Review", group: "in_progress" });
      const row1Item = core.createItem({
        spaceId: space.id,
        title: "Row 1",
        statusId: review.id,
      });
      core.undoLatestUserAction(); // undo createItem (item now in Trash with Review)
      core.undoLatestUserAction(); // undo createStatus (Review removed)
      expect(core.getStatus(review.id)).toBeNull();
      core.redoLatestUserAction(); // redo createStatus (Review back)
      core.redoLatestUserAction(); // redo createItem (item active again)
      expect(statusNameOf(row1Item.id)).toBe("Review");
      expect(core.getItem(row1Item.id)?.completedAt).toBeNull();

      // Row 2: Delete item in "In Progress", delete status "In Progress", ⌘Z twice -> item is in "In Progress"
      const row2Item = core.createItem({
        spaceId: space.id,
        title: "Row 2",
        statusId: byName("In Progress").id,
      });
      core.deleteItem(row2Item.id);
      core.deleteStatus(byName("In Progress").id);
      core.undoLatestUserAction(); // undo deleteStatus
      core.undoLatestUserAction(); // undo deleteItem
      expect(statusNameOf(row2Item.id)).toBe("In Progress");
      expect(core.getItem(row2Item.id)?.completedAt).toBeNull();

      // Row 3: Delete done item, delete status "Done", ⌘Z twice -> item is done with exact timestamp
      const row3Item = core.createItem({
        spaceId: space.id,
        title: "Row 3",
        statusId: byName("Done").id,
      });
      const origCompletedAt = core.getItem(row3Item.id)?.completedAt;
      expect(origCompletedAt).toBeTruthy();
      core.deleteItem(row3Item.id);
      core.deleteStatus(byName("Done").id, byName("Todo").id);
      core.undoLatestUserAction(); // undo deleteStatus
      core.undoLatestUserAction(); // undo deleteItem
      expect(statusNameOf(row3Item.id)).toBe("Done");
      expect(core.getItem(row3Item.id)?.completedAt).toBe(origCompletedAt);

      // Row 4: Delete open item in "In Progress", delete "In Progress" sending items to "Done", ⌘Z twice -> open in "In Progress"
      const row4Item = core.createItem({
        spaceId: space.id,
        title: "Row 4",
        statusId: byName("In Progress").id,
      });
      core.deleteItem(row4Item.id);
      core.deleteStatus(byName("In Progress").id, byName("Done").id);
      core.undoLatestUserAction(); // undo deleteStatus
      core.undoLatestUserAction(); // undo deleteItem
      expect(statusNameOf(row4Item.id)).toBe("In Progress");
      expect(core.getItem(row4Item.id)?.completedAt).toBeNull();

      // Redo Row 4 twice -> item in Trash is back in "Done" (matching the original fallback!)
      core.redoLatestUserAction();
      core.redoLatestUserAction();
      const trashedRow4 = core.conn.db
        .prepare("SELECT status_id, completed_at FROM items WHERE id = ?")
        .get(row4Item.id) as { status_id: string | null; completed_at: string | null };
      expect(trashedRow4.status_id).toBe(byName("Done").id);
      expect(trashedRow4.completed_at).toBeTruthy();
    } finally {
      core.close();
    }
  });

  it("3. keeps a page's linkedItemId when item and page are restored from Trash in either order or via ⌘Z twice", () => {
    const { core } = createPreparedCore();
    try {
      const { space } = core.createSpace({ name: "Home", template: "project" });
      const item = core.createItem({ spaceId: space.id, title: "Kitchen remodel" });
      const page = core.createPage({
        spaceId: space.id,
        title: "Remodel notes",
        contentMd: "Cabinet ideas",
        linkedItemId: item.id,
      });

      // Path A: delete item, delete page, press ⌘Z twice (restores page first, then item)
      core.deleteItem(item.id);
      core.deletePage(page.id);
      core.undoLatestUserAction(); // page comes back while item is still in Trash
      expect(core.getPage(page.id)?.linkedItemId).toBe(item.id);
      core.undoLatestUserAction(); // item comes back
      expect(core.getPage(page.id)?.linkedItemId).toBe(item.id);

      // Path B: delete item, delete page, restore page first from Trash, then restore item
      core.deleteItem(item.id);
      core.deletePage(page.id);
      const restoredPage = core.restoreFromTrash({ entityType: "page", id: page.id });
      expect(restoredPage.warnings).toEqual([]);
      expect(core.getPage(page.id)?.linkedItemId).toBe(item.id);
      core.restoreFromTrash({ entityType: "item", id: item.id });
      expect(core.getPage(page.id)?.linkedItemId).toBe(item.id);
    } finally {
      core.close();
    }
  });

  it("4. enforces subtask Space === parent Space on create, update, and out-of-order History undo of a Space move", () => {
    const { core } = createPreparedCore();
    try {
      const home = core.createSpace({ name: "Home", template: "project" }).space;
      const shop = core.createSpace({ name: "Shop", template: "project" }).space;
      const parent = core.createItem({ spaceId: home.id, title: "Renovate porch" });

      // Creating without explicit spaceId inherits parent's Space
      const inherited = core.createItem({ parentId: parent.id, title: "Measure boards" });
      expect(inherited.spaceId).toBe(home.id);

      // Creating with a conflicting spaceId refuses with VALIDATION
      expect(() =>
        core.createItem({ spaceId: shop.id, parentId: parent.id, title: "Wrong space sub" }),
      ).toThrow(/same Space as its parent item.*"Home"/);
      expect(() =>
        core.createItem({ spaceId: null, parentId: parent.id, title: "No space sub" }),
      ).toThrow(/same Space as its parent item.*"Home"/);

      // Updating an existing item to attach under a parent in another Space refuses with VALIDATION
      const shopItem = core.createItem({ spaceId: shop.id, title: "Order nails" });
      expect(() => core.updateItem(shopItem.id, { parentId: parent.id })).toThrow(
        /same Space as its parent item.*"Home"/,
      );
      expect(() => core.updateItem(shopItem.id, { parentId: parent.id, spaceId: shop.id })).toThrow(
        /same Space as its parent item.*"Home"/,
      );

      // Updating BOTH spaceId and parentId to match parent's Space succeeds
      const movedUnderParent = core.updateItem(shopItem.id, {
        spaceId: home.id,
        parentId: parent.id,
      });
      expect(movedUnderParent.spaceId).toBe(home.id);
      expect(movedUnderParent.parentId).toBe(parent.id);

      // Move parent to Shop, add a new subtask + grandchild there, then undo the move in History!
      core.updateItem(parent.id, { spaceId: shop.id });
      const moveEv = core
        .listEvents({ limit: 10 })
        .find((e) => e.action === "item.updated" && e.entityId === parent.id);
      expect(moveEv).toBeTruthy();

      const addedInShop = core.createItem({
        parentId: parent.id,
        title: "Added in Shop",
      });
      const grandchildInShop = core.createItem({
        parentId: addedInShop.id,
        title: "Grandchild in Shop",
      });
      expect(addedInShop.spaceId).toBe(shop.id);
      expect(grandchildInShop.spaceId).toBe(shop.id);

      // Undo the Space move in History -> parent AND new subtasks all come back to Home!
      const undoRes = core.undoChange(moveEv?.id ?? "");
      expect(core.getItem(parent.id)?.spaceId).toBe(home.id);
      expect(core.getItem(addedInShop.id)?.spaceId).toBe(home.id);
      expect(core.getItem(addedInShop.id)?.parentId).toBe(parent.id);
      expect(core.getItem(grandchildInShop.id)?.spaceId).toBe(home.id);
      expect(core.getItem(grandchildInShop.id)?.parentId).toBe(addedInShop.id);
      assertInvariants(core, "after History undo of Space move");

      // Undoing that History undo (or pressing ⇧⌘Z) takes all of them cleanly back to Shop!
      core.undoChange(undoRes.event.id);
      expect(core.getItem(parent.id)?.spaceId).toBe(shop.id);
      expect(core.getItem(addedInShop.id)?.spaceId).toBe(shop.id);
      expect(core.getItem(grandchildInShop.id)?.spaceId).toBe(shop.id);
      assertInvariants(core, "after redoing History undo of Space move");
    } finally {
      core.close();
    }
  });

  it("5. syncs status consistently when undoing a completedAt change in History after moving to a Space", () => {
    const { core } = createPreparedCore();
    try {
      const { space } = core.createSpace({ name: "Home", template: "project" });
      const byName = (name: string) =>
        core.listStatuses(space.id).find((s) => s.name === name) as Status;

      // Case A: Reopen an item in Intake -> move to Space -> undo the reopening in History
      const itemA = core.createItem({ title: "Pay water bill" });
      core.updateItem(itemA.id, { completedAt: core.nowIso() });
      core.updateItem(itemA.id, { completedAt: null });
      const reopenEv = core.listEvents({ limit: 1 })[0];
      expect(reopenEv?.action).toBe("item.updated");

      core.updateItem(itemA.id, { spaceId: space.id });
      expect(core.getItem(itemA.id)?.statusId).toBe(byName("Todo").id);
      expect(core.getItem(itemA.id)?.completedAt).toBeNull();

      const undoReopen = core.undoChange(reopenEv?.id ?? "");
      expect(core.getItem(itemA.id)?.completedAt).not.toBeNull();
      expect(core.getItem(itemA.id)?.statusId).toBe(byName("Done").id);
      assertInvariants(core, "after undoing Intake reopen in Space");

      // Redoing that undo reopens it cleanly back to Todo
      core.undoChange(undoReopen.event.id);
      expect(core.getItem(itemA.id)?.completedAt).toBeNull();
      expect(core.getItem(itemA.id)?.statusId).toBe(byName("Todo").id);

      // Case B: Complete an item in Intake -> move to Space (where Todo was deleted!) -> undo completion in History
      const { space: spNoTodo } = core.createSpace({ name: "NoTodo", template: "project" });
      const noTodoByName = (name: string) =>
        core.listStatuses(spNoTodo.id).find((s) => s.name === name) as Status;
      core.deleteStatus(noTodoByName("Todo").id, noTodoByName("In Progress").id);

      const itemB = core.createItem({ title: "File taxes" });
      core.updateItem(itemB.id, { completedAt: core.nowIso() });
      const completeEv = core.listEvents({ limit: 1 })[0];
      core.updateItem(itemB.id, { spaceId: spNoTodo.id });
      expect(core.getItem(itemB.id)?.statusId).toBe(noTodoByName("Done").id);

      core.undoChange(completeEv?.id ?? "");
      expect(core.getItem(itemB.id)?.completedAt).toBeNull();
      expect(core.getItem(itemB.id)?.statusId).toBe(noTodoByName("In Progress").id);
      assertInvariants(core, "after undoing Intake completion in Space without Todo");
    } finally {
      core.close();
    }
  });

  it("6. guards partial batch undo, trashed-subtask restore after parent move, completed move from Space without Done, and pinned trashed items", () => {
    const { core } = createPreparedCore();
    try {
      const home = core.createSpace({ name: "Home", template: "project" });
      const shop = core.createSpace({ name: "Shop", template: "project" });
      const shopDoing = shop.statuses.find((s) => s.group === "in_progress") as Status;

      // Partial batch undo of parent+subtask Space move when parent status changed since must not strand subtask
      const p = core.createItem({ spaceId: home.space.id, title: "Parent" });
      const s = core.createItem({ parentId: p.id, title: "Child" });
      core.updateItem(p.id, { spaceId: shop.space.id });
      const moveBatchId = core.listEvents({ limit: 1 })[0]?.batchId ?? "";
      expect(moveBatchId).toBeTruthy();
      core.updateItem(p.id, { statusId: shopDoing.id });
      expect(() => core.undoBatch(moveBatchId)).toThrow();
      expect(core.getItem(p.id)?.spaceId).toBe(shop.space.id);
      expect(core.getItem(s.id)?.spaceId).toBe(shop.space.id);
      assertInvariants(core, "after conflicted partial batch undo of Space move");

      // Undoing delete of a trashed subtask after its parent moved to another Space detaches it cleanly
      const p2 = core.createItem({ spaceId: home.space.id, title: "Parent 2" });
      const s2 = core.createItem({ parentId: p2.id, title: "Child 2" });
      core.deleteItem(s2.id);
      const delS2Ev = core.listEvents({ limit: 1 })[0];
      core.updateItem(p2.id, { spaceId: shop.space.id });
      core.undoChange(delS2Ev?.id ?? "");
      expect(core.getItem(s2.id)?.spaceId).toBe(home.space.id);
      expect(core.getItem(s2.id)?.parentId).toBeNull();
      assertInvariants(core, "after undoing trashed subtask delete when parent moved Spaces");

      // Completing an item in a Space with no Done status, moving to a Space WITH Done, and ⌘Z back
      const noDone = core.createSpace({ name: "NoDone", template: "project" });
      const noDoneDone = noDone.statuses.find((st) => st.group === "done") as Status;
      const noDoneTodo = noDone.statuses.find((st) => st.group === "todo") as Status;
      core.deleteStatus(noDoneDone.id, noDoneTodo.id);
      const itemNoDone = core.createItem({ spaceId: noDone.space.id, title: "Finished early" });
      core.updateItem(itemNoDone.id, { completedAt: core.nowIso() });
      const origDoneAt = core.getItem(itemNoDone.id)?.completedAt;
      core.updateItem(itemNoDone.id, { spaceId: shop.space.id });
      expect(core.getItem(itemNoDone.id)?.statusId).toBe(
        shop.statuses.find((st) => st.group === "done")?.id,
      );
      core.undoLatestUserAction();
      expect(core.getItem(itemNoDone.id)?.spaceId).toBe(noDone.space.id);
      expect(core.getItem(itemNoDone.id)?.completedAt).toBe(origDoneAt);
      assertInvariants(core, "after undoing move of completed item from Space without Done");

      // Pinning an item, deleting it, pinning another item, then pressing ⌘Z twice restores first pin
      const pinA = core.createItem({ title: "Pin A" });
      const pinB = core.createItem({ title: "Pin B" });
      core.togglePin({ entityType: "item", id: pinA.id });
      core.deleteItem(pinA.id);
      core.togglePin({ entityType: "item", id: pinB.id });
      core.undoLatestUserAction(); // undo pin B
      core.undoLatestUserAction(); // undo delete A
      expect(core.listPinnedEntries().map((e) => e.id)).toEqual([pinA.id]);
    } finally {
      core.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Seeded Random Undo / Redo Property Test (50 runs x 85 mutations)
// ---------------------------------------------------------------------------

describe("Seeded random undo/redo property tests (#66)", () => {
  const BASE_SEED = 66_2026;

  it("50 seeded runs x 85 random mutations: exact ⌘Z back to step 0 and ⇧⌘Z back to step N with all invariants", () => {
    const RUNS = 50;
    const TARGET_STEPS = 85;

    for (let run = 0; run < RUNS; run += 1) {
      const seed = BASE_SEED + run * 7919;
      const rng = createRng(seed);
      const { core, advanceClock } = createPreparedCore(
        Date.UTC(2026, 11, 22, 10, 0, 0) + run * 86_400_000,
      );
      // Pre-initialize the workspace default Personal Space + Inbox list before step 0 so
      // untargeted createItem/createPage/createHabit actions don't perform a one-time system
      // Space bootstrap mid-trace outside the user undo stack.
      const personalSeed = core.createSpace({ name: "Personal", template: "life_area" }).space;
      const inboxSeed = core.createList({ spaceId: personalSeed.id, name: "Inbox" });
      core.setInboxListId(inboxSeed.id);
      core.conn.db.exec("DELETE FROM event_log");
      const state: GeneratorState = {
        counter: 0,
        knownSpaceIds: [personalSeed.id],
        knownItemIds: [],
        knownPageIds: [],
        knownHabitIds: [],
        knownCycleIds: [],
        advanceMs: advanceClock,
      };

      const snapshots: DbSnapshot[] = [captureSnapshot(core)];
      const trace: string[] = [];
      const completedWithoutDoneIds = new Set<string>();
      const completedWithoutDoneAtStep: Array<Set<string>> = [new Set()];

      try {
        let attempts = 0;
        while (trace.length < TARGET_STEPS && attempts < TARGET_STEPS * 4) {
          attempts += 1;
          const action = pickAction(rng);
          const prevSeq = latestEventSeq(core);
          const prevSnap = snapshots[snapshots.length - 1] as DbSnapshot;
          try {
            const desc = action.run(core, rng, state);
            const nextSeq = latestEventSeq(core);
            if (desc === null || nextSeq === prevSeq) {
              continue;
            }
            trace.push(`${trace.length + 1}:${desc}`);
            const snap = captureSnapshot(core);
            snapshots.push(snap);
            assertInvariants(
              core,
              `run=${run} seed=${seed} forward step=${trace.length} (${desc})`,
              { knownCompletedWithoutDoneIds: completedWithoutDoneIds },
            );
            completedWithoutDoneAtStep.push(new Set(completedWithoutDoneIds));
          } catch (err) {
            if (err instanceof B4WorkError) {
              // Refused mutations must NEVER leave partial writes behind
              assertSnapshotsEqual(
                captureSnapshot(core),
                prevSnap,
                `run=${run} seed=${seed} refused ${action.name} after [${trace.slice(-5).join(", ")}]`,
              );
              continue;
            }
            throw new Error(
              `Unexpected error in run=${run} seed=${seed} action=${action.name} trace=[${trace.join(" -> ")}]: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        const totalSteps = trace.length;
        expect(totalSteps, `run=${run} seed=${seed} produced too few steps`).toBeGreaterThan(20);

        // Press ⌘Z all the way back to step 0, comparing full DB state & invariants at every step
        for (let step = totalSteps - 1; step >= 0; step -= 1) {
          const res = core.undoLatestUserAction();
          expect(
            res?.status,
            `run=${run} seed=${seed} undo to step=${step} (undoing ${trace[step]}) trace=[${trace.join(" -> ")}]`,
          ).toBe("undone");
          assertSnapshotsEqual(
            captureSnapshot(core),
            snapshots[step] as DbSnapshot,
            `run=${run} seed=${seed} undo->step=${step} (undid ${trace[step]})`,
          );
          assertInvariants(core, `run=${run} seed=${seed} undo->step=${step}`, {
            knownCompletedWithoutDoneIds: new Set(completedWithoutDoneAtStep[step]),
          });
        }
        expect(
          core.undoLatestUserAction(),
          `run=${run} seed=${seed} extra undo at step 0`,
        ).toBeNull();

        // Press ⇧⌘Z all the way forward to step N, comparing full DB state & invariants at every step
        for (let step = 1; step <= totalSteps; step += 1) {
          const res = core.redoLatestUserAction();
          expect(
            res?.status,
            `run=${run} seed=${seed} redo to step=${step} (redoing ${trace[step - 1]}) trace=[${trace.join(" -> ")}]`,
          ).toBe("redone");
          assertSnapshotsEqual(
            captureSnapshot(core),
            snapshots[step] as DbSnapshot,
            `run=${run} seed=${seed} redo->step=${step} (redid ${trace[step - 1]})`,
          );
          assertInvariants(core, `run=${run} seed=${seed} redo->step=${step}`, {
            knownCompletedWithoutDoneIds: new Set(completedWithoutDoneAtStep[step]),
          });
        }
        expect(
          core.redoLatestUserAction(),
          `run=${run} seed=${seed} extra redo at step N`,
        ).toBeNull();
      } finally {
        core.close();
      }
    }
  }, 120_000);

  it("20 seeded runs of random out-of-order History undos always preserve every workspace invariant", () => {
    const RUNS = 20;
    const FORWARD_STEPS = 50;
    const HISTORY_UNDOS = 25;

    for (let run = 0; run < RUNS; run += 1) {
      const seed = BASE_SEED + 100_000 + run * 7919;
      const rng = createRng(seed);
      const { core, advanceClock } = createPreparedCore(
        Date.UTC(2026, 11, 22, 10, 0, 0) + run * 86_400_000,
      );
      const state: GeneratorState = {
        counter: 0,
        knownSpaceIds: [],
        knownItemIds: [],
        knownPageIds: [],
        knownHabitIds: [],
        knownCycleIds: [],
        advanceMs: advanceClock,
      };
      const trace: string[] = [];
      const completedWithoutDoneIds = new Set<string>();

      try {
        let attempts = 0;
        while (trace.length < FORWARD_STEPS && attempts < FORWARD_STEPS * 4) {
          attempts += 1;
          const action = pickAction(rng);
          const prevSeq = latestEventSeq(core);
          try {
            const desc = action.run(core, rng, state);
            if (desc !== null && latestEventSeq(core) > prevSeq) {
              trace.push(desc);
              assertInvariants(core, `history forward run=${run} seed=${seed} (${desc})`, {
                allowSoftDeletedCycleRef: true,
                knownCompletedWithoutDoneIds: completedWithoutDoneIds,
              });
            }
          } catch (err) {
            if (!(err instanceof B4WorkError)) throw err;
          }
        }

        for (let u = 0; u < HISTORY_UNDOS; u += 1) {
          const events = core.listEvents({ limit: 100 }).filter((e) => e.undoable && !e.isUndone);
          if (events.length === 0) break;
          const target = rng.pick(events);
          const beforeSnap = captureSnapshot(core);
          try {
            core.undoChange(target.id);
            trace.push(`historyUndo(${target.action}:${target.entityType})`);
            assertInvariants(
              core,
              `history run=${run} seed=${seed} undo#${u} (${target.action}) trace=[${trace.join(" -> ")}]`,
              {
                allowSoftDeletedCycleRef: true,
                knownCompletedWithoutDoneIds: completedWithoutDoneIds,
              },
            );
          } catch (err) {
            if (err instanceof B4WorkError) {
              assertSnapshotsEqual(
                captureSnapshot(core),
                beforeSnap,
                `history run=${run} seed=${seed} refused undo#${u} (${target.action})`,
              );
              continue;
            }
            throw err;
          }
        }
      } finally {
        core.close();
      }
    }
  }, 60_000);
});
