import { randomUUID } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { generateOrderKeyBetween, generateOrderKeysBetween } from "@b4work/contracts/order";
import { foldText } from "@b4work/contracts/searchWords";
import { normalizeWikiTarget } from "@b4work/contracts/wikiLinks";
import { createPreUpgradeBackup } from "./backup.ts";

export const OLDER_SCHEMA_ERROR_MESSAGE =
  "This data is from an older B4Work. Start it once to bring it up to date.";

export interface SqliteConnectionOptions {
  /**
   * Allows applying pending schema migrations to an existing database.
   * Defaults to `false` so direct CLI/MCP commands never silently upgrade an older database;
   * only the server daemon and backup restore pass `true`.
   * Brand-new empty databases always initialize cleanly regardless of this setting.
   */
  allowMigrate?: boolean;
  /**
   * When upgrading an existing file-backed database, automatically save and verify a
   * `b4work-before-upgrade-*` snapshot before executing migrations. Defaults to `true`.
   */
  backupBeforeMigrate?: boolean;
  /** Clock used for timestamps (such as pre-upgrade backup filenames). */
  clock?: () => Date;
}

export interface Migration {
  id: number;
  namespace: string;
  name: string;
  /** Table-rebuild migrations run with `PRAGMA foreign_keys = OFF` and verify `PRAGMA foreign_key_check`. */
  disableForeignKeys?: boolean;
  sql?: string;
  run?: (db: DatabaseSync, nowIso: string) => void;
}

interface NewerSchemaMigration {
  namespace: string;
  highestId: number;
  maxKnownId: number | null;
}

function findNewerSchemaMigration(
  appliedRows: ReadonlyArray<{ namespace: string; id: number }>,
): NewerSchemaMigration | null {
  const maxKnownByNamespace = new Map<string, number>();
  for (const migration of MIGRATIONS) {
    const prev = maxKnownByNamespace.get(migration.namespace) ?? 0;
    if (migration.id > prev) {
      maxKnownByNamespace.set(migration.namespace, migration.id);
    }
  }

  const newerByNamespace = new Map<string, NewerSchemaMigration>();
  for (const row of appliedRows) {
    const maxKnown = maxKnownByNamespace.get(row.namespace);
    if (maxKnown !== undefined && row.id <= maxKnown) continue;
    const existing = newerByNamespace.get(row.namespace);
    if (!existing || row.id > existing.highestId) {
      newerByNamespace.set(row.namespace, {
        namespace: row.namespace,
        highestId: row.id,
        maxKnownId: maxKnown ?? null,
      });
    }
  }

  if (newerByNamespace.size === 0) return null;
  const sorted = Array.from(newerByNamespace.values()).sort((a, b) => {
    if (a.namespace === "core") return -1;
    if (b.namespace === "core") return 1;
    return a.namespace.localeCompare(b.namespace);
  });
  return sorted[0] ?? null;
}

function formatNewerSchemaError(newer: NewerSchemaMigration): string {
  const supportNote =
    newer.maxKnownId !== null
      ? `supports up to ${newer.namespace}:${newer.maxKnownId}`
      : `unknown module "${newer.namespace}"`;
  return `Database schema (${newer.namespace}:${newer.highestId}) is newer than this B4Work version (${supportNote}). Please upgrade B4Work before opening this database.`;
}

function compactLongItemOrderKeys(db: DatabaseSync): void {
  // Compacts any column containing a key longer than 8 characters (including soft-deleted items
  // in Trash so restoring them returns them strictly between their original neighbors) while
  // leaving already-short columns untouched.
  const buckets = db
    .prepare(
      `SELECT DISTINCT space_id, status_id
       FROM items
       WHERE LENGTH(position) > 8`,
    )
    .all() as Array<{ space_id: string | null; status_id: string | null }>;

  if (buckets.length === 0) return;

  const selectBucket = db.prepare(
    `SELECT id
     FROM items
     WHERE space_id IS ? AND status_id IS ?
     ORDER BY position ASC, created_at ASC, id ASC`,
  );
  const updatePosition = db.prepare("UPDATE items SET position = ? WHERE id = ?");

  for (const bucket of buckets) {
    const rows = selectBucket.all(bucket.space_id, bucket.status_id) as Array<{ id: string }>;
    if (rows.length === 0) continue;
    const keys = generateOrderKeysBetween(null, null, rows.length);
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const key = keys[i];
      if (row && key) {
        updatePosition.run(key, row.id);
      }
    }
  }
}

const MIGRATIONS: readonly Migration[] = [
  {
    id: 1,
    namespace: "core",
    name: "initial_hardened_schema",
    sql: `
      CREATE TABLE app_state (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE spaces (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT 'layers',
        color TEXT NOT NULL DEFAULT '#6366f1',
        template TEXT NOT NULL DEFAULT 'blank'
          CHECK (template IN ('project', 'life_area', 'habits', 'blank')),
        repo_path TEXT,
        settings_json TEXT NOT NULL DEFAULT '{}',
        version INTEGER NOT NULL DEFAULT 1,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_spaces_active ON spaces(created_at) WHERE deleted_at IS NULL;

      CREATE TABLE statuses (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        "group" TEXT NOT NULL
          CHECK ("group" IN ('backlog', 'todo', 'in_progress', 'done', 'canceled')),
        name TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '#64748b',
        position INTEGER NOT NULL DEFAULT 0,
        is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1))
      );
      CREATE INDEX idx_statuses_space_pos ON statuses(space_id, position);
      CREATE UNIQUE INDEX idx_statuses_one_default
        ON statuses(space_id) WHERE is_default = 1;

      CREATE TABLE items (
        id TEXT PRIMARY KEY,
        space_id TEXT REFERENCES spaces(id) ON DELETE RESTRICT,
        type TEXT NOT NULL DEFAULT 'task'
          CHECK (type IN ('task', 'intake', 'goal', 'habit')),
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status_id TEXT REFERENCES statuses(id) ON DELETE RESTRICT,
        priority TEXT NOT NULL DEFAULT 'none'
          CHECK (priority IN ('none', 'low', 'medium', 'high', 'urgent')),
        scheduled_for TEXT,
        due_at TEXT,
        parent_id TEXT REFERENCES items(id) ON DELETE SET NULL,
        position TEXT NOT NULL DEFAULT 'aV',
        fields_json TEXT NOT NULL DEFAULT '{}',
        meta_json TEXT NOT NULL DEFAULT '{}',
        source TEXT NOT NULL DEFAULT 'user'
          CHECK (source IN ('user', 'agent', 'sense')),
        external_ref TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        completed_at TEXT,
        archived_at TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_items_space_status_pos
        ON items(space_id, status_id, position) WHERE deleted_at IS NULL;
      CREATE INDEX idx_items_scheduled
        ON items(scheduled_for) WHERE deleted_at IS NULL AND archived_at IS NULL;
      CREATE INDEX idx_items_intake
        ON items(type, space_id) WHERE deleted_at IS NULL AND archived_at IS NULL;
      CREATE UNIQUE INDEX idx_items_external_ref
        ON items(source, external_ref) WHERE external_ref IS NOT NULL AND deleted_at IS NULL;

      -- External-content FTS5 on integer rowid with WHEN guard so position/status updates skip FTS
      CREATE VIRTUAL TABLE items_fts USING fts5(
        title,
        description,
        content='items',
        content_rowid='rowid'
      );

      CREATE TRIGGER items_ai AFTER INSERT ON items BEGIN
        INSERT INTO items_fts(rowid, title, description)
        VALUES (new.rowid, new.title, new.description);
      END;

      CREATE TRIGGER items_ad AFTER DELETE ON items BEGIN
        INSERT INTO items_fts(items_fts, rowid, title, description)
        VALUES ('delete', old.rowid, old.title, old.description);
      END;

      CREATE TRIGGER items_au AFTER UPDATE OF title, description ON items
      WHEN old.title IS NOT new.title OR old.description IS NOT new.description BEGIN
        INSERT INTO items_fts(items_fts, rowid, title, description)
        VALUES ('delete', old.rowid, old.title, old.description);
        INSERT INTO items_fts(rowid, title, description)
        VALUES (new.rowid, new.title, new.description);
      END;

      CREATE TABLE pages (
        id TEXT PRIMARY KEY,
        space_id TEXT REFERENCES spaces(id) ON DELETE RESTRICT,
        kind TEXT NOT NULL DEFAULT 'doc' CHECK (kind IN ('doc', 'daily_log')),
        date_key TEXT,
        title TEXT NOT NULL,
        content_md TEXT NOT NULL DEFAULT '',
        linked_item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
        version INTEGER NOT NULL DEFAULT 1,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_pages_space ON pages(space_id) WHERE deleted_at IS NULL;
      CREATE UNIQUE INDEX idx_pages_daily_unique
        ON pages(COALESCE(space_id, ''), date_key)
        WHERE kind = 'daily_log' AND date_key IS NOT NULL AND deleted_at IS NULL;

      CREATE VIRTUAL TABLE pages_fts USING fts5(
        title,
        content_md,
        content='pages',
        content_rowid='rowid'
      );

      CREATE TRIGGER pages_ai AFTER INSERT ON pages BEGIN
        INSERT INTO pages_fts(rowid, title, content_md)
        VALUES (new.rowid, new.title, new.content_md);
      END;

      CREATE TRIGGER pages_ad AFTER DELETE ON pages BEGIN
        INSERT INTO pages_fts(pages_fts, rowid, title, content_md)
        VALUES ('delete', old.rowid, old.title, old.content_md);
      END;

      CREATE TRIGGER pages_au AFTER UPDATE OF title, content_md ON pages
      WHEN old.title IS NOT new.title OR old.content_md IS NOT new.content_md BEGIN
        INSERT INTO pages_fts(pages_fts, rowid, title, content_md)
        VALUES ('delete', old.rowid, old.title, old.content_md);
        INSERT INTO pages_fts(rowid, title, content_md)
        VALUES (new.rowid, new.title, new.content_md);
      END;

      CREATE TABLE module_configs (
        id TEXT PRIMARY KEY,
        module_id TEXT NOT NULL,
        space_id TEXT REFERENCES spaces(id) ON DELETE CASCADE,
        global_mode TEXT CHECK (global_mode IS NULL OR global_mode IN ('enabled', 'per_space', 'disabled')),
        space_enabled INTEGER CHECK (space_enabled IS NULL OR space_enabled IN (0, 1)),
        settings_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_module_configs_global
        ON module_configs(module_id) WHERE space_id IS NULL;
      CREATE UNIQUE INDEX idx_module_configs_space
        ON module_configs(module_id, space_id) WHERE space_id IS NOT NULL;

      -- Strictly append-only event log (undoes are recorded via undoes_seq, never mutated in place)
      CREATE TABLE event_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        batch_id TEXT,
        actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
        actor_id TEXT NOT NULL,
        thread_id TEXT,
        action TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        patch_before_json TEXT,
        patch_after_json TEXT,
        undoes_seq INTEGER REFERENCES event_log(seq),
        schema_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_event_log_entity ON event_log(entity_type, entity_id, seq);
      CREATE INDEX idx_event_log_undoes ON event_log(undoes_seq) WHERE undoes_seq IS NOT NULL;

      CREATE TABLE proposals (
        id TEXT PRIMARY KEY,
        space_id TEXT REFERENCES spaces(id) ON DELETE SET NULL,
        thread_id TEXT,
        kind TEXT NOT NULL,
        command_id TEXT NOT NULL,
        title TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'approved', 'executed', 'rejected', 'failed', 'expired')),
        requested_by TEXT NOT NULL DEFAULT 'agent',
        resolved_by TEXT,
        idempotency_key TEXT,
        tainted INTEGER NOT NULL DEFAULT 0 CHECK (tainted IN (0, 1)),
        result_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX idx_proposals_status ON proposals(status);
      CREATE UNIQUE INDEX idx_proposals_idempotency
        ON proposals(idempotency_key) WHERE idempotency_key IS NOT NULL;
    `,
  },
  {
    id: 1,
    namespace: "custom_fields",
    name: "field_definitions_table",
    sql: `
      CREATE TABLE field_definitions (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        label TEXT NOT NULL,
        type TEXT NOT NULL
          CHECK (type IN ('text', 'number', 'select', 'date', 'checkbox', 'url', 'rating')),
        options_json TEXT NOT NULL DEFAULT '[]',
        position INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_field_defs_space_key
        ON field_definitions(space_id, key) WHERE deleted_at IS NULL;
      CREATE INDEX idx_field_defs_space_pos
        ON field_definitions(space_id, position) WHERE deleted_at IS NULL;
    `,
  },
  {
    id: 1,
    namespace: "habits",
    name: "habits_and_entries_tables",
    sql: `
      CREATE TABLE habits (
        id TEXT PRIMARY KEY,
        space_id TEXT REFERENCES spaces(id) ON DELETE RESTRICT,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        cadence TEXT NOT NULL DEFAULT 'daily'
          CHECK (cadence IN ('daily', 'weekdays', 'weekly')),
        target_per_week INTEGER NOT NULL DEFAULT 7
          CHECK (target_per_week BETWEEN 1 AND 7),
        color TEXT NOT NULL DEFAULT '#10b981',
        archived_at TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_habits_active
        ON habits(space_id) WHERE deleted_at IS NULL AND archived_at IS NULL;

      CREATE TABLE habit_entries (
        id TEXT PRIMARY KEY,
        habit_id TEXT NOT NULL REFERENCES habits(id) ON DELETE CASCADE,
        date_key TEXT NOT NULL,
        completed INTEGER NOT NULL DEFAULT 1 CHECK (completed IN (0, 1)),
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_habit_entries_unique
        ON habit_entries(habit_id, date_key);
      CREATE INDEX idx_habit_entries_date
        ON habit_entries(date_key);
    `,
  },
  {
    id: 1,
    namespace: "pages",
    name: "page_revisions_table",
    sql: `
      CREATE TABLE page_revisions (
        id TEXT PRIMARY KEY,
        page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        title TEXT NOT NULL,
        content_md TEXT NOT NULL,
        actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
        actor_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_page_revisions_page
        ON page_revisions(page_id, version DESC);
    `,
  },
  {
    id: 2,
    namespace: "core",
    name: "item_waiting_on_and_batch_index",
    sql: `
      ALTER TABLE items ADD COLUMN waiting_on TEXT
        CHECK (waiting_on IS NULL OR waiting_on IN ('me', 'agent', 'other', 'date'));
      ALTER TABLE items ADD COLUMN waiting_note TEXT;
      ALTER TABLE items ADD COLUMN agent_ref TEXT;

      CREATE INDEX idx_items_waiting_on
        ON items(waiting_on) WHERE deleted_at IS NULL AND archived_at IS NULL AND completed_at IS NULL;
      CREATE INDEX idx_event_log_batch
        ON event_log(batch_id, seq) WHERE batch_id IS NOT NULL;
    `,
  },
  {
    id: 3,
    namespace: "core",
    name: "item_recurrence_and_subtask_index",
    sql: `
      ALTER TABLE items ADD COLUMN repeat_rule_json TEXT;
      CREATE INDEX idx_items_parent
        ON items(parent_id) WHERE deleted_at IS NULL AND parent_id IS NOT NULL;
    `,
  },
  {
    id: 1,
    namespace: "cycles",
    name: "cycles_table_and_item_link",
    sql: `
      CREATE TABLE cycles (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK (status IN ('upcoming', 'active', 'completed')),
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_cycles_space
        ON cycles(space_id, start_date DESC) WHERE deleted_at IS NULL;

      ALTER TABLE items ADD COLUMN cycle_id TEXT REFERENCES cycles(id) ON DELETE SET NULL;
      CREATE INDEX idx_items_cycle
        ON items(cycle_id) WHERE deleted_at IS NULL AND cycle_id IS NOT NULL;
    `,
  },
  {
    id: 1,
    namespace: "routines",
    name: "scheduled_routines_and_runs",
    sql: `
      CREATE TABLE scheduled_routines (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL UNIQUE
          CHECK (kind IN ('daily_backup', 'weekly_review_page', 'github_sync')),
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        cadence TEXT NOT NULL DEFAULT 'daily'
          CHECK (cadence IN ('hourly', 'daily', 'weekly')),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        config_json TEXT NOT NULL DEFAULT '{}',
        last_run_at TEXT,
        last_status TEXT CHECK (last_status IS NULL OR last_status IN ('ok', 'error')),
        last_summary TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE routine_runs (
        id TEXT PRIMARY KEY,
        routine_id TEXT NOT NULL REFERENCES scheduled_routines(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('ok', 'error')),
        summary TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL
      );
      CREATE INDEX idx_routine_runs_routine ON routine_runs(routine_id, finished_at DESC);
    `,
  },
  {
    namespace: "agents",
    id: 1,
    name: "standing_orders_table",
    sql: `
      CREATE TABLE standing_orders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        command_id TEXT NOT NULL CHECK (command_id IN (
          'items.create',
          'items.update',
          'intake.capture',
          'intake.triage',
          'pages.create',
          'pages.update',
          'pages.upsert_daily_log',
          'today.schedule_item',
          'today.rollover',
          'agents.ask_human',
          'agents.finish_work'
        )),
        space_id TEXT REFERENCES spaces(id) ON DELETE CASCADE,
        actor_id TEXT,
        max_per_hour INTEGER NOT NULL DEFAULT 20 CHECK (max_per_hour BETWEEN 1 AND 200),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX idx_standing_orders_unique_scope
        ON standing_orders(command_id, COALESCE(space_id, ''), COALESCE(actor_id, ''));
      CREATE INDEX idx_standing_orders_match
        ON standing_orders(enabled, command_id, space_id, actor_id);
      CREATE INDEX idx_proposals_resolved_by_at
        ON proposals(resolved_by, resolved_at) WHERE resolved_by IS NOT NULL;
    `,
  },
  {
    namespace: "today",
    id: 1,
    name: "focus_sessions_table",
    sql: `
      CREATE TABLE focus_sessions (
        id TEXT PRIMARY KEY,
        space_id TEXT REFERENCES spaces(id) ON DELETE SET NULL,
        item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
        label TEXT NOT NULL DEFAULT '',
        planned_minutes INTEGER NOT NULL CHECK (planned_minutes BETWEEN 1 AND 240),
        actual_minutes INTEGER NOT NULL DEFAULT 0 CHECK (actual_minutes >= 0),
        status TEXT NOT NULL DEFAULT 'running'
          CHECK (status IN ('running', 'completed', 'canceled')),
        date_key TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        note TEXT NOT NULL DEFAULT '',
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX idx_focus_one_running
        ON focus_sessions(status) WHERE status = 'running' AND deleted_at IS NULL;
      CREATE INDEX idx_focus_date
        ON focus_sessions(date_key, status) WHERE deleted_at IS NULL;
      CREATE INDEX idx_focus_item
        ON focus_sessions(item_id) WHERE item_id IS NOT NULL AND deleted_at IS NULL;
    `,
  },
  {
    namespace: "core",
    id: 4,
    name: "labels_table_and_item_label_ids",
    sql: `
      CREATE TABLE labels (
        id TEXT PRIMARY KEY,
        space_id TEXT REFERENCES spaces(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '#6366f1',
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX idx_labels_scope_name
        ON labels(COALESCE(space_id, ''), LOWER(name)) WHERE deleted_at IS NULL;
      CREATE INDEX idx_labels_space
        ON labels(space_id) WHERE deleted_at IS NULL;

      ALTER TABLE items ADD COLUMN label_ids_json TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    id: 5,
    namespace: "core",
    name: "item_blocked_by_ids",
    sql: `
      ALTER TABLE items ADD COLUMN blocked_by_ids_json TEXT NOT NULL DEFAULT '[]';
      CREATE INDEX idx_items_has_blockers
        ON items(id) WHERE deleted_at IS NULL AND blocked_by_ids_json != '[]';
    `,
  },
  {
    id: 6,
    namespace: "core",
    name: "item_comments_table",
    sql: `
      CREATE TABLE item_comments (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
        actor_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note'
          CHECK (kind IN ('note', 'question', 'answer', 'handoff')),
        body TEXT NOT NULL,
        thread_id TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX idx_item_comments_item
        ON item_comments(item_id, created_at ASC) WHERE deleted_at IS NULL;
    `,
  },
  {
    id: 7,
    namespace: "core",
    name: "item_comments_fts",
    sql: `
      CREATE VIRTUAL TABLE item_comments_fts USING fts5(
        body,
        content='item_comments',
        content_rowid='rowid'
      );

      CREATE TRIGGER item_comments_ai AFTER INSERT ON item_comments BEGIN
        INSERT INTO item_comments_fts(rowid, body) VALUES (new.rowid, new.body);
      END;

      CREATE TRIGGER item_comments_ad AFTER DELETE ON item_comments BEGIN
        INSERT INTO item_comments_fts(item_comments_fts, rowid, body)
        VALUES ('delete', old.rowid, old.body);
      END;

      CREATE TRIGGER item_comments_au AFTER UPDATE OF body ON item_comments
      WHEN old.body IS NOT new.body BEGIN
        INSERT INTO item_comments_fts(item_comments_fts, rowid, body)
        VALUES ('delete', old.rowid, old.body);
        INSERT INTO item_comments_fts(rowid, body) VALUES (new.rowid, new.body);
      END;

      INSERT INTO item_comments_fts(item_comments_fts) VALUES('rebuild');
    `,
  },
  {
    id: 8,
    namespace: "core",
    name: "performance_indexes",
    sql: `
      CREATE INDEX IF NOT EXISTS idx_items_completed_at
        ON items(completed_at)
        WHERE deleted_at IS NULL AND archived_at IS NULL AND completed_at IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_items_due_at
        ON items(due_at)
        WHERE deleted_at IS NULL AND archived_at IS NULL AND due_at IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_items_archived_at
        ON items(archived_at DESC)
        WHERE deleted_at IS NULL AND archived_at IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_pages_linked_item
        ON pages(linked_item_id)
        WHERE deleted_at IS NULL AND linked_item_id IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_event_log_actor_created
        ON event_log(actor_type, created_at);
    `,
  },
  {
    id: 9,
    namespace: "core",
    name: "performance_indexes_v2",
    sql: `
      CREATE INDEX IF NOT EXISTS idx_event_log_undoes_seq
        ON event_log(seq DESC, undoes_seq, id)
        WHERE undoes_seq IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_pages_space_updated
        ON pages(space_id, updated_at DESC)
        WHERE deleted_at IS NULL;

      CREATE INDEX IF NOT EXISTS idx_habit_entries_habit_completed
        ON habit_entries(habit_id, date_key)
        WHERE completed = 1;
    `,
  },
  {
    id: 10,
    namespace: "core",
    name: "item_effort_and_day_slot",
    sql: `
      ALTER TABLE items ADD COLUMN estimated_minutes INTEGER
        CHECK (estimated_minutes IS NULL OR estimated_minutes BETWEEN 1 AND 480);
      ALTER TABLE items ADD COLUMN day_slot TEXT
        CHECK (day_slot IS NULL OR day_slot IN ('morning', 'afternoon', 'evening'));
    `,
  },
  {
    id: 11,
    namespace: "core",
    name: "performance_indexes_v3",
    sql: `
      CREATE INDEX IF NOT EXISTS idx_items_deleted_at
        ON items(deleted_at DESC)
        WHERE deleted_at IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_pages_deleted_at
        ON pages(deleted_at DESC)
        WHERE deleted_at IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_spaces_deleted_at
        ON spaces(deleted_at DESC)
        WHERE deleted_at IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_habits_deleted_at
        ON habits(deleted_at DESC)
        WHERE deleted_at IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_cycles_deleted_at
        ON cycles(deleted_at DESC)
        WHERE deleted_at IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_event_log_actor_seq
        ON event_log(actor_type, seq DESC);

      CREATE INDEX IF NOT EXISTS idx_event_log_entity_seq
        ON event_log(entity_type, seq DESC);

      CREATE INDEX IF NOT EXISTS idx_pages_updated_id
        ON pages(updated_at DESC, id ASC)
        WHERE deleted_at IS NULL;

      CREATE INDEX IF NOT EXISTS idx_pages_space_updated_id
        ON pages(space_id, updated_at DESC, id ASC)
        WHERE deleted_at IS NULL;

      CREATE INDEX IF NOT EXISTS idx_items_open_agent_ref
        ON items(updated_at DESC)
        WHERE deleted_at IS NULL AND archived_at IS NULL AND completed_at IS NULL
          AND agent_ref IS NOT NULL AND TRIM(agent_ref) != '';
    `,
  },
  {
    id: 1,
    namespace: "email",
    name: "email_messages",
    // Which emails became which items. Kept apart from the items, so Undo never forgets an email.
    sql: `
      CREATE TABLE email_messages (
        message_key TEXT PRIMARY KEY,
        thread_key TEXT NOT NULL,
        message_id TEXT NOT NULL,
        item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
        received_at TEXT NOT NULL,
        added_at TEXT NOT NULL,
        filed_at TEXT,
        needs_agent INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_email_messages_thread ON email_messages(thread_key, added_at DESC);
      CREATE INDEX idx_email_messages_message_id ON email_messages(message_id);
      CREATE INDEX idx_email_messages_item ON email_messages(item_id);

      CREATE TABLE email_agent_starts (
        id INTEGER PRIMARY KEY,
        item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
        started_at TEXT NOT NULL,
        by_user INTEGER NOT NULL
      );
      CREATE INDEX idx_email_agent_starts_item ON email_agent_starts(item_id, id);
    `,
  },
  {
    id: 12,
    namespace: "core",
    name: "compact_long_item_order_keys",
    run: (db) => {
      compactLongItemOrderKeys(db);
    },
  },
  {
    id: 13,
    namespace: "core",
    name: "align_subtask_spaces_with_parents",
    run: (db, nowIso) => {
      // One-time repair for subtasks previously in a different Space from their parent.
      // - Subtasks whose own move is in History stay in their chosen Space and leave their parent.
      // - Subtasks left behind when their parent moved follow their parent's Space.
      // Every change is logged under one system/upgrade History batch so it is visible and undoable.
      const rows = db
        .prepare(
          `SELECT i.id, i.title, i.parent_id, i.space_id, i.type, i.status_id, i.cycle_id,
                  i.label_ids_json, i.position, i.completed_at, i.archived_at,
                  i.waiting_on, i.waiting_note, i.meta_json, i.version, i.created_at,
                  st."group" AS status_group
           FROM items i
           LEFT JOIN statuses st ON st.id = i.status_id
           WHERE i.deleted_at IS NULL`,
        )
        .all() as Array<{
        id: string;
        title: string;
        parent_id: string | null;
        space_id: string | null;
        type: string;
        status_id: string | null;
        cycle_id: string | null;
        label_ids_json: string;
        position: string;
        completed_at: string | null;
        archived_at: string | null;
        waiting_on: string | null;
        waiting_note: string | null;
        meta_json: string;
        version: number;
        created_at: string;
        status_group: string | null;
      }>;

      if (rows.length === 0) return;

      const byId = new Map(rows.map((r) => [r.id, r]));
      const activeSpaces = new Map(
        (
          db.prepare("SELECT id, name FROM spaces WHERE deleted_at IS NULL").all() as Array<{
            id: string;
            name: string;
          }>
        ).map((r) => [r.id, r.name]),
      );
      const statusRows = db
        .prepare(
          `SELECT id, space_id, "group", is_default, position
           FROM statuses
           ORDER BY space_id, is_default DESC, position ASC`,
        )
        .all() as Array<{
        id: string;
        space_id: string;
        group: string;
        is_default: number;
        position: number;
      }>;
      const statusesBySpace = new Map<string, typeof statusRows>();
      for (const st of statusRows) {
        const list = statusesBySpace.get(st.space_id) ?? [];
        list.push(st);
        statusesBySpace.set(st.space_id, list);
      }
      const activeLabels = new Map(
        (
          db.prepare("SELECT id, space_id FROM labels WHERE deleted_at IS NULL").all() as Array<{
            id: string;
            space_id: string | null;
          }>
        ).map((l) => [l.id, l.space_id]),
      );

      // Walk active (non-undone) event_log entries to tell intentionally moved subtasks apart from
      // subtasks left behind when their parent moved in 1.7.0.
      const undoRows = db
        .prepare(
          "SELECT seq, undoes_seq FROM event_log WHERE undoes_seq IS NOT NULL ORDER BY seq DESC",
        )
        .all() as Array<{ seq: number; undoes_seq: number }>;
      const undoneSeqs = new Set<number>();
      for (const u of undoRows) {
        if (!undoneSeqs.has(u.seq)) {
          undoneSeqs.add(u.undoes_seq);
        }
      }

      const spaceMoveRows = db
        .prepare(
          `SELECT seq, entity_id, patch_before_json, patch_after_json
           FROM event_log
           WHERE entity_type = 'item'
             AND action IN ('item.updated', 'event.undone')
             AND patch_after_json LIKE '%"spaceId"%'
           ORDER BY seq ASC`,
        )
        .all() as Array<{
        seq: number;
        entity_id: string;
        patch_before_json: string | null;
        patch_after_json: string | null;
      }>;
      const latestSpaceMoveByItem = new Map<
        string,
        { seq: number; beforeSpaceId: string | null | undefined; afterSpaceId: string | null }
      >();
      for (const ev of spaceMoveRows) {
        if (undoneSeqs.has(ev.seq)) continue;
        let afterObj: Record<string, unknown> | null = null;
        let beforeObj: Record<string, unknown> | null = null;
        try {
          afterObj = ev.patch_after_json
            ? (JSON.parse(ev.patch_after_json) as Record<string, unknown>)
            : null;
        } catch {
          afterObj = null;
        }
        if (!afterObj || !Object.hasOwn(afterObj, "spaceId")) continue;
        try {
          beforeObj = ev.patch_before_json
            ? (JSON.parse(ev.patch_before_json) as Record<string, unknown>)
            : null;
        } catch {
          beforeObj = null;
        }
        const afterSpaceId = (afterObj.spaceId as string | null) ?? null;
        const beforeSpaceId =
          beforeObj && Object.hasOwn(beforeObj, "spaceId")
            ? ((beforeObj.spaceId as string | null) ?? null)
            : undefined;
        if (beforeSpaceId !== undefined && beforeSpaceId === afterSpaceId) continue;
        latestSpaceMoveByItem.set(ev.entity_id, {
          seq: ev.seq,
          beforeSpaceId,
          afterSpaceId,
        });
      }

      // Compute depth from topmost active ancestor; items in a parent cycle return -1 and are skipped.
      const depthOf = (itemId: string): number => {
        const seen = new Set<string>([itemId]);
        let depth = 0;
        let cur = byId.get(itemId);
        while (cur?.parent_id && byId.has(cur.parent_id)) {
          if (seen.has(cur.parent_id)) return -1;
          seen.add(cur.parent_id);
          depth += 1;
          cur = byId.get(cur.parent_id);
        }
        return depth;
      };

      const candidates = rows
        .map((row) => ({ row, depth: depthOf(row.id) }))
        .filter((entry) => entry.depth >= 1)
        .sort((a, b) => {
          if (a.depth !== b.depth) return a.depth - b.depth;
          if (a.row.created_at !== b.row.created_at) {
            return a.row.created_at.localeCompare(b.row.created_at);
          }
          return a.row.id.localeCompare(b.row.id);
        });

      if (candidates.length === 0) return;

      const detachStmt = db.prepare(
        `UPDATE items
         SET parent_id = NULL, version = version + 1, updated_at = ?
         WHERE id = ?`,
      );
      const moveStmt = db.prepare(
        `UPDATE items
         SET space_id = ?, type = ?, status_id = ?, cycle_id = NULL, label_ids_json = ?,
             position = ?, archived_at = ?, waiting_on = ?, waiting_note = ?, meta_json = ?,
             version = version + 1, updated_at = ?
         WHERE id = ?`,
      );
      const selectLastPosition = db.prepare(
        `SELECT position FROM items
         WHERE space_id IS ? AND status_id IS ? AND deleted_at IS NULL
         ORDER BY position DESC LIMIT 1`,
      );
      const insertEventStmt = db.prepare(
        `INSERT INTO event_log (
           id, batch_id, actor_type, actor_id, thread_id, action,
           entity_type, entity_id, summary, patch_before_json, patch_after_json,
           undoes_seq, schema_version, created_at
         ) VALUES (?, ?, 'system', 'upgrade', NULL, 'item.updated', 'item', ?, ?, ?, ?, NULL, 1, ?)`,
      );

      let batchId: string | null = null;
      const ensureBatchId = (): string => {
        if (!batchId) batchId = randomUUID();
        return batchId;
      };

      for (const { row } of candidates) {
        if (!row.parent_id) continue;
        const parent = byId.get(row.parent_id);
        if (!parent) continue;
        const targetSpaceId = parent.space_id;
        if (targetSpaceId !== null && !activeSpaces.has(targetSpaceId)) continue;
        if (row.space_id === targetSpaceId) continue;

        // Check whether this subtask was intentionally moved to its current Space by itself.
        const subMove = latestSpaceMoveByItem.get(row.id);
        let latestAncestorMove:
          | { seq: number; beforeSpaceId: string | null | undefined; afterSpaceId: string | null }
          | undefined;
        let anc: typeof parent | undefined = parent;
        const seenAnc = new Set<string>([row.id]);
        while (anc && !seenAnc.has(anc.id)) {
          seenAnc.add(anc.id);
          const m = latestSpaceMoveByItem.get(anc.id);
          if (m && (!latestAncestorMove || m.seq > latestAncestorMove.seq)) {
            latestAncestorMove = m;
          }
          anc = anc.parent_id ? byId.get(anc.parent_id) : undefined;
        }
        const ancestorLeftSubtaskBehind = Boolean(
          latestAncestorMove &&
            (latestAncestorMove.beforeSpaceId === undefined ||
              latestAncestorMove.beforeSpaceId === row.space_id),
        );
        const movedIndependently = Boolean(
          subMove &&
            subMove.afterSpaceId === row.space_id &&
            (!latestAncestorMove ||
              subMove.seq > latestAncestorMove.seq ||
              !ancestorLeftSubtaskBehind),
        );

        if (movedIndependently) {
          const prevParentId = row.parent_id;
          detachStmt.run(nowIso, row.id);
          row.parent_id = null;
          row.version += 1;

          insertEventStmt.run(
            randomUUID(),
            ensureBatchId(),
            row.id,
            `Detached subtask "${row.title}" from "${parent.title}"`,
            JSON.stringify({ parentId: prevParentId }),
            JSON.stringify({ parentId: null }),
            nowIso,
          );
          continue;
        }

        const effectiveGroup = row.status_group ?? (row.completed_at !== null ? "done" : null);
        const nextType = targetSpaceId !== null && row.type === "intake" ? "task" : row.type;

        let nextStatusId: string | null = null;
        let nextStatusGroup: string | null = null;
        let canceledFallback = false;
        if (targetSpaceId !== null) {
          const targetStatuses = statusesBySpace.get(targetSpaceId) ?? [];
          const matched = effectiveGroup
            ? targetStatuses.find((s) => s.group === effectiveGroup)
            : undefined;
          if (matched) {
            nextStatusId = matched.id;
            nextStatusGroup = matched.group;
          } else {
            if (effectiveGroup === "canceled" && row.completed_at === null) {
              canceledFallback = true;
            }
            nextStatusId = targetStatuses[0]?.id ?? null;
            nextStatusGroup = targetStatuses[0]?.group ?? null;
          }
        } else if (effectiveGroup === "canceled" && row.completed_at === null) {
          canceledFallback = true;
        }

        let prevLabels: string[] = [];
        try {
          const parsed = JSON.parse(row.label_ids_json);
          if (Array.isArray(parsed)) {
            prevLabels = parsed.filter((v): v is string => typeof v === "string");
          }
        } catch {
          prevLabels = [];
        }
        const nextLabels = prevLabels.filter((lid) => {
          if (!activeLabels.has(lid)) return false;
          const labelSpace = activeLabels.get(lid);
          return labelSpace === null || labelSpace === targetSpaceId;
        });

        let prevMeta: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(row.meta_json);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            prevMeta = parsed as Record<string, unknown>;
          }
        } catch {
          prevMeta = {};
        }

        let nextArchivedAt = row.archived_at;
        let nextWaitingOn = row.waiting_on;
        let nextWaitingNote = row.waiting_note;
        let nextMeta = prevMeta;
        if (canceledFallback && nextArchivedAt === null) {
          nextArchivedAt = nowIso;
          nextWaitingOn = null;
          nextWaitingNote = null;
          nextMeta = { ...prevMeta, canceledStatusFallback: true };
        }

        const lastPosRow = selectLastPosition.get(targetSpaceId, nextStatusId) as
          | { position: string }
          | undefined;
        const nextPosition = generateOrderKeyBetween(lastPosRow?.position ?? null, null);

        const patchBefore: Record<string, unknown> = { spaceId: row.space_id };
        const patchAfter: Record<string, unknown> = { spaceId: targetSpaceId };
        if (nextType !== row.type) {
          patchBefore.type = row.type;
          patchAfter.type = nextType;
        }
        if (nextStatusId !== row.status_id) {
          patchBefore.statusId = row.status_id;
          patchAfter.statusId = nextStatusId;
        }
        if (row.cycle_id !== null) {
          patchBefore.cycleId = row.cycle_id;
          patchAfter.cycleId = null;
        }
        const nextLabelsJson = JSON.stringify(nextLabels);
        if (JSON.stringify(prevLabels) !== nextLabelsJson) {
          patchBefore.labelIds = prevLabels;
          patchAfter.labelIds = nextLabels;
        }
        if (nextPosition !== row.position) {
          patchBefore.position = row.position;
          patchAfter.position = nextPosition;
        }
        if (nextArchivedAt !== row.archived_at) {
          patchBefore.archivedAt = row.archived_at;
          patchAfter.archivedAt = nextArchivedAt;
        }
        if (nextWaitingOn !== row.waiting_on) {
          patchBefore.waitingOn = row.waiting_on;
          patchAfter.waitingOn = nextWaitingOn;
        }
        if (nextWaitingNote !== row.waiting_note) {
          patchBefore.waitingNote = row.waiting_note;
          patchAfter.waitingNote = nextWaitingNote;
        }
        const nextMetaJson = JSON.stringify(nextMeta);
        if (nextMeta !== prevMeta) {
          patchBefore.meta = prevMeta;
          patchAfter.meta = nextMeta;
        }

        moveStmt.run(
          targetSpaceId,
          nextType,
          nextStatusId,
          nextLabelsJson,
          nextPosition,
          nextArchivedAt,
          nextWaitingOn,
          nextWaitingNote,
          nextMetaJson,
          nowIso,
          row.id,
        );

        row.space_id = targetSpaceId;
        row.type = nextType;
        row.status_id = nextStatusId;
        row.status_group = nextStatusGroup;
        row.cycle_id = null;
        row.label_ids_json = nextLabelsJson;
        row.position = nextPosition;
        row.archived_at = nextArchivedAt;
        row.waiting_on = nextWaitingOn;
        row.waiting_note = nextWaitingNote;
        row.meta_json = nextMetaJson;
        row.version += 1;

        const targetSpaceName = targetSpaceId ? activeSpaces.get(targetSpaceId) : null;
        const summary = targetSpaceName
          ? `Moved subtask "${row.title}" to ${targetSpaceName}`
          : `Took subtask "${row.title}" out of its Space`;

        insertEventStmt.run(
          randomUUID(),
          ensureBatchId(),
          row.id,
          summary,
          JSON.stringify(patchBefore),
          JSON.stringify(patchAfter),
          nowIso,
        );
      }
    },
  },
  {
    id: 14,
    namespace: "core",
    name: "mirror_state_table",
    // What this B4Work last wrote into or read from each Markdown folder, so another B4Work's
    // files are never mistaken for files deleted here or silently overwritten.
    sql: `
      CREATE TABLE mirror_state (
        folder_path TEXT NOT NULL,
        entity_type TEXT NOT NULL CHECK (entity_type IN ('page', 'item')),
        entity_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        entity_version INTEGER NOT NULL,
        owned_by_export INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (folder_path, entity_type, entity_id)
      );
      CREATE INDEX idx_mirror_state_folder_rel ON mirror_state(folder_path, rel_path);
    `,
  },
  {
    id: 15,
    namespace: "core",
    name: "compact_deleted_item_order_keys",
    // Idempotent cleanup for databases that already ran an earlier core:12 (which skipped
    // soft-deleted items) or restored/undid a long >8-char key in the meantime.
    run: (db) => {
      compactLongItemOrderKeys(db);
    },
  },
  {
    id: 16,
    namespace: "core",
    name: "event_log_redacted_at",
    // Marks history entries whose stored text/details a human permanently erased while keeping the
    // row and sequence number intact.
    sql: `
      ALTER TABLE event_log ADD COLUMN redacted_at TEXT;
    `,
  },
  {
    id: 17,
    namespace: "core",
    name: "item_comments_edited_at",
    // Records when a comment was explicitly edited so the UI shows "Edited" without false
    // positives from JSON imports or delete+undo.
    sql: `
      ALTER TABLE item_comments ADD COLUMN edited_at TEXT;
    `,
  },
  {
    id: 18,
    namespace: "core",
    name: "preserve_existing_habits_space_agents_off",
    // Existing "Routines and habits" Spaces started with Agents off by default. Now that new ones
    // start with Agents on, pin existing ones without an explicit override to off so upgrading
    // never silently opens a previously closed Space to agents.
    run: (db, nowIso) => {
      const existingHabitsSpaces = db
        .prepare(
          `SELECT s.id
           FROM spaces s
           WHERE s.template = 'habits'
             AND NOT EXISTS (
               SELECT 1 FROM module_configs mc
               WHERE mc.module_id = 'agents'
                 AND mc.space_id = s.id
                 AND mc.space_enabled IS NOT NULL
             )`,
        )
        .all() as Array<{ id: string }>;
      const existingRow = db.prepare(
        "SELECT id FROM module_configs WHERE module_id = 'agents' AND space_id = ?",
      );
      const updateStmt = db.prepare(
        "UPDATE module_configs SET space_enabled = 0, updated_at = ? WHERE id = ?",
      );
      const insertStmt = db.prepare(
        `INSERT INTO module_configs
           (id, module_id, space_id, global_mode, space_enabled, settings_json, updated_at)
         VALUES (?, 'agents', ?, NULL, 0, '{}', ?)`,
      );
      for (const { id } of existingHabitsSpaces) {
        const row = existingRow.get(id) as { id: string } | undefined;
        if (row) {
          updateStmt.run(nowIso, row.id);
        } else {
          insertStmt.run(randomUUID(), id, nowIso);
        }
      }
    },
  },
  {
    id: 19,
    namespace: "core",
    name: "normalize_due_at_to_day_only",
    // Keep the calendar day already shown on any existing due_at that carries a time of day,
    // normalizing it to B4Work's canonical day-only format (YYYY-MM-DDT23:59:59.000Z).
    sql: `
      UPDATE items
      SET due_at = substr(due_at, 1, 10) || 'T23:59:59.000Z'
      WHERE due_at IS NOT NULL
        AND due_at NOT LIKE '____-__-__T23:59:59.000Z'
        AND due_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*';
    `,
  },
  {
    id: 20,
    namespace: "core",
    name: "clear_later_on_scheduled_items",
    // An item cannot be planned for a day and put off to Later ("date") at the same time.
    // For any existing item with both, the planned day counts and it leaves Later (keeping
    // items waiting on a person, agent, or "me" untouched).
    sql: `
      UPDATE items
      SET waiting_on = NULL,
          waiting_note = NULL,
          meta_json = CASE
            WHEN json_valid(meta_json) AND json_type(meta_json, '$.waitingSince') IS NOT NULL
              THEN json_remove(meta_json, '$.waitingSince')
            ELSE meta_json
          END
      WHERE scheduled_for IS NOT NULL
        AND waiting_on = 'date';
    `,
  },
  {
    id: 21,
    namespace: "core",
    name: "comment_approved_kind_and_agent_reads",
    // 1. Rebuild item_comments to allow kind = 'approved' alongside existing kinds while
    //    preserving every row, rowid, edited_at, foreign key, index, and FTS5 triggers/index.
    // 2. Add agent_item_reads to track what each agent has read or written on an item so
    //    unread user answers and recent Looks good approvals stay visible until actually read.
    disableForeignKeys: true,
    sql: `
      DROP TRIGGER IF EXISTS item_comments_ai;
      DROP TRIGGER IF EXISTS item_comments_ad;
      DROP TRIGGER IF EXISTS item_comments_au;

      CREATE TABLE item_comments_new (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
        actor_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note'
          CHECK (kind IN ('note', 'question', 'answer', 'handoff', 'approved')),
        body TEXT NOT NULL,
        thread_id TEXT,
        deleted_at TEXT,
        edited_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT INTO item_comments_new (
        rowid, id, item_id, actor_type, actor_id, kind, body, thread_id,
        deleted_at, edited_at, created_at, updated_at
      )
      SELECT
        rowid, id, item_id, actor_type, actor_id, kind, body, thread_id,
        deleted_at, edited_at, created_at, updated_at
      FROM item_comments;

      DROP TABLE item_comments;
      ALTER TABLE item_comments_new RENAME TO item_comments;

      CREATE INDEX idx_item_comments_item
        ON item_comments(item_id, created_at ASC) WHERE deleted_at IS NULL;

      CREATE TRIGGER item_comments_ai AFTER INSERT ON item_comments BEGIN
        INSERT INTO item_comments_fts(rowid, body) VALUES (new.rowid, new.body);
      END;

      CREATE TRIGGER item_comments_ad AFTER DELETE ON item_comments BEGIN
        INSERT INTO item_comments_fts(item_comments_fts, rowid, body)
        VALUES ('delete', old.rowid, old.body);
      END;

      CREATE TRIGGER item_comments_au AFTER UPDATE OF body ON item_comments
      WHEN old.body IS NOT new.body BEGIN
        INSERT INTO item_comments_fts(item_comments_fts, rowid, body)
        VALUES ('delete', old.rowid, old.body);
        INSERT INTO item_comments_fts(rowid, body) VALUES (new.rowid, new.body);
      END;

      INSERT INTO item_comments_fts(item_comments_fts) VALUES('rebuild');

      CREATE TABLE agent_item_reads (
        agent_key TEXT NOT NULL,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        read_at TEXT NOT NULL,
        last_comment_rowid INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_key, item_id)
      );
      CREATE INDEX idx_agent_item_reads_item
        ON agent_item_reads(item_id, read_at DESC);
    `,
  },
  {
    id: 22,
    namespace: "core",
    name: "habit_target_history",
    // Remember each past week's weekly goal when a habit's target changes so raising or lowering
    // days per week never rewrites earlier weeks' streaks or Metrics planned-day counts.
    sql: `
      ALTER TABLE habits ADD COLUMN target_history_json TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    id: 23,
    namespace: "core",
    name: "proposal_based_on_item_id",
    // Records which source item (such as an email) prompted an agent proposal so approval cards
    // can show its title, sender, and excerpt with a link instead of a raw UUID.
    sql: `
      ALTER TABLE proposals ADD COLUMN based_on_item_id TEXT REFERENCES items(id) ON DELETE SET NULL;
    `,
  },
  {
    id: 2,
    namespace: "today",
    name: "focus_sessions_pause_and_open_ended",
    // Rebuild focus_sessions so:
    // 1. planned_minutes is nullable for open-ended ("Until I stop") count-up sessions.
    // 2. status allows 'paused', with paused_at, paused_ms, and checked_in_at persisted server-side.
    // 3. idx_focus_one_active guarantees at most one active ('running' or 'paused') session at a time.
    disableForeignKeys: true,
    sql: `
      CREATE TABLE focus_sessions_new (
        id TEXT PRIMARY KEY,
        space_id TEXT REFERENCES spaces(id) ON DELETE SET NULL,
        item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
        label TEXT NOT NULL DEFAULT '',
        planned_minutes INTEGER CHECK (planned_minutes IS NULL OR planned_minutes BETWEEN 1 AND 240),
        actual_minutes INTEGER NOT NULL DEFAULT 0 CHECK (actual_minutes >= 0),
        status TEXT NOT NULL DEFAULT 'running'
          CHECK (status IN ('running', 'paused', 'completed', 'canceled')),
        date_key TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        paused_at TEXT,
        paused_ms INTEGER NOT NULL DEFAULT 0 CHECK (paused_ms >= 0),
        checked_in_at TEXT,
        note TEXT NOT NULL DEFAULT '',
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT INTO focus_sessions_new (
        id, space_id, item_id, label, planned_minutes, actual_minutes, status,
        date_key, started_at, ended_at, paused_at, paused_ms, checked_in_at,
        note, deleted_at, created_at, updated_at
      )
      SELECT
        id, space_id, item_id, label, planned_minutes, actual_minutes, status,
        date_key, started_at, ended_at, NULL, 0, NULL,
        note, deleted_at, created_at, updated_at
      FROM focus_sessions;

      DROP TABLE focus_sessions;
      ALTER TABLE focus_sessions_new RENAME TO focus_sessions;

      CREATE UNIQUE INDEX idx_focus_one_active
        ON focus_sessions((1)) WHERE status IN ('running', 'paused') AND deleted_at IS NULL;
      CREATE INDEX idx_focus_date
        ON focus_sessions(date_key, status) WHERE deleted_at IS NULL;
      CREATE INDEX idx_focus_item
        ON focus_sessions(item_id) WHERE item_id IS NOT NULL AND deleted_at IS NULL;
    `,
  },
  {
    id: 2,
    namespace: "agents",
    name: "standing_orders_active_commands",
    // Keep only standing order commands that connected agents can actually propose (including
    // habits.log for ask-first Spaces) and drop legacy dead command IDs.
    disableForeignKeys: true,
    sql: `
      CREATE TABLE standing_orders_new (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        command_id TEXT NOT NULL CHECK (command_id IN (
          'items.create',
          'items.update',
          'pages.create',
          'pages.update',
          'pages.upsert_daily_log',
          'habits.log'
        )),
        space_id TEXT REFERENCES spaces(id) ON DELETE CASCADE,
        actor_id TEXT,
        max_per_hour INTEGER NOT NULL DEFAULT 20 CHECK (max_per_hour BETWEEN 1 AND 200),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT INTO standing_orders_new (
        id, name, enabled, command_id, space_id, actor_id, max_per_hour, created_at, updated_at
      )
      SELECT
        id, name, enabled, command_id, space_id, actor_id, max_per_hour, created_at, updated_at
      FROM standing_orders
      WHERE command_id IN (
        'items.create',
        'items.update',
        'pages.create',
        'pages.update',
        'pages.upsert_daily_log',
        'habits.log'
      );

      DROP TABLE standing_orders;
      ALTER TABLE standing_orders_new RENAME TO standing_orders;

      CREATE UNIQUE INDEX idx_standing_orders_unique_scope
        ON standing_orders(command_id, COALESCE(space_id, ''), COALESCE(actor_id, ''));
      CREATE INDEX idx_standing_orders_match
        ON standing_orders(enabled, command_id, space_id, actor_id);
    `,
  },
  {
    id: 24,
    namespace: "core",
    name: "item_sibling_position",
    // Subtasks keep their own checklist order (sibling_position), separate from board column
    // position, so ticking, unticking, or changing a subtask's status never moves it in its
    // checklist. Existing subtasks are ordered by the order in which they were added.
    sql: `
      ALTER TABLE items ADD COLUMN sibling_position TEXT;
      CREATE INDEX IF NOT EXISTS idx_items_parent_sibling_pos
        ON items(parent_id, sibling_position)
        WHERE deleted_at IS NULL AND parent_id IS NOT NULL;
    `,
    run: (db) => {
      const parentRows = db
        .prepare("SELECT DISTINCT parent_id FROM items WHERE parent_id IS NOT NULL")
        .all() as Array<{ parent_id: string }>;
      const selectChildren = db.prepare(
        `SELECT id
         FROM items
         WHERE parent_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      );
      const updateSiblingPos = db.prepare("UPDATE items SET sibling_position = ? WHERE id = ?");
      for (const { parent_id } of parentRows) {
        const children = selectChildren.all(parent_id) as Array<{ id: string }>;
        if (children.length === 0) continue;
        const keys = generateOrderKeysBetween(null, null, children.length);
        for (let i = 0; i < children.length; i += 1) {
          const child = children[i];
          const key = keys[i];
          if (child && key) {
            updateSiblingPos.run(key, child.id);
          }
        }
      }
    },
  },
  {
    id: 25,
    namespace: "core",
    name: "cycle_finished_summary",
    // Snapshot a finished cycle's item counts and carry-over destination so moving, archiving,
    // deleting, or reopening items later never rewrites what the finished cycle achieved.
    sql: `
      ALTER TABLE cycles ADD COLUMN finished_summary_json TEXT;
    `,
  },
  {
    id: 26,
    namespace: "core",
    name: "space_archive_and_order",
    // First-class Space archiving (hides finished Spaces from active lists while keeping
    // completed work, focus time, and pages in Metrics, Weekly review, and search) and
    // custom Space ordering.
    sql: `
      ALTER TABLE spaces ADD COLUMN archived_at TEXT;
      ALTER TABLE spaces ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX IF NOT EXISTS idx_spaces_order
        ON spaces(position, created_at) WHERE deleted_at IS NULL;
    `,
    run: (db) => {
      const rows = db
        .prepare(
          `SELECT id FROM spaces
           ORDER BY (deleted_at IS NOT NULL) ASC, created_at ASC, rowid ASC`,
        )
        .all() as Array<{ id: string }>;
      const stmt = db.prepare("UPDATE spaces SET position = ? WHERE id = ?");
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        if (row) stmt.run(i, row.id);
      }
    },
  },
  {
    id: 27,
    namespace: "core",
    name: "habit_breaks_order_and_targets",
    // 1. Add custom ordering (`position`), break/holiday intervals (`breaks_json`), and optional
    //    numeric daily goal & unit (`daily_target`, `unit`) to `habits`.
    // 2. Add optional numeric daily amount (`value`) and a partial notes index to `habit_entries`.
    // 3. Assign distinct fractional order keys to all existing habits in their creation order.
    sql: `
      ALTER TABLE habits ADD COLUMN position TEXT NOT NULL DEFAULT '';
      ALTER TABLE habits ADD COLUMN breaks_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE habits ADD COLUMN daily_target REAL
        CHECK (daily_target IS NULL OR daily_target > 0);
      ALTER TABLE habits ADD COLUMN unit TEXT NOT NULL DEFAULT '';

      ALTER TABLE habit_entries ADD COLUMN value REAL
        CHECK (value IS NULL OR value >= 0);

      CREATE INDEX IF NOT EXISTS idx_habit_entries_notes
        ON habit_entries(habit_id, date_key DESC)
        WHERE note != '';
    `,
    run: (db) => {
      const rows = db
        .prepare("SELECT id FROM habits ORDER BY created_at ASC, rowid ASC")
        .all() as Array<{ id: string }>;
      if (rows.length === 0) return;
      const keys = generateOrderKeysBetween(null, null, rows.length);
      const stmt = db.prepare("UPDATE habits SET position = ? WHERE id = ?");
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const key = keys[i];
        if (row && key) stmt.run(key, row.id);
      }
    },
  },
  {
    id: 28,
    namespace: "core",
    name: "space_projects",
    // First-class Projects inside any Space (Space -> optional Project -> Item -> Subtask).
    sql: `
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#6366f1',
        status TEXT NOT NULL DEFAULT 'active'
          CHECK (status IN ('planned', 'active', 'paused', 'done', 'canceled')),
        target_date TEXT,
        position TEXT NOT NULL DEFAULT 'aV',
        settings_json TEXT NOT NULL DEFAULT '{}',
        version INTEGER NOT NULL DEFAULT 1,
        archived_at TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_projects_space_pos
        ON projects(space_id, position) WHERE deleted_at IS NULL;
      CREATE UNIQUE INDEX idx_projects_space_slug
        ON projects(space_id, slug) WHERE deleted_at IS NULL;

      ALTER TABLE items ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
      CREATE INDEX idx_items_project
        ON items(project_id) WHERE deleted_at IS NULL;
    `,
  },
  {
    id: 29,
    namespace: "core",
    name: "foreign_key_indexes",
    // Non-partial indexes on every foreign key column previously hidden behind a partial
    // `WHERE deleted_at IS NULL` index or non-leading composite column, so SQLite's FK
    // enforcement on DELETE/UPDATE uses index SEARCH instead of full table SCANs.
    sql: `
      -- items foreign keys
      DROP INDEX IF EXISTS idx_items_parent;
      CREATE INDEX IF NOT EXISTS idx_items_parent ON items(parent_id);

      CREATE INDEX IF NOT EXISTS idx_items_status_id ON items(status_id);

      DROP INDEX IF EXISTS idx_items_cycle;
      CREATE INDEX IF NOT EXISTS idx_items_cycle ON items(cycle_id);

      CREATE INDEX IF NOT EXISTS idx_items_space_id ON items(space_id);

      -- item_comments foreign key
      DROP INDEX IF EXISTS idx_item_comments_item;
      CREATE INDEX IF NOT EXISTS idx_item_comments_item ON item_comments(item_id, created_at ASC);

      -- focus_sessions foreign keys
      DROP INDEX IF EXISTS idx_focus_item;
      CREATE INDEX IF NOT EXISTS idx_focus_item ON focus_sessions(item_id);
      CREATE INDEX IF NOT EXISTS idx_focus_space ON focus_sessions(space_id);

      -- pages foreign keys
      DROP INDEX IF EXISTS idx_pages_linked_item;
      CREATE INDEX IF NOT EXISTS idx_pages_linked_item ON pages(linked_item_id);
      DROP INDEX IF EXISTS idx_pages_space;
      CREATE INDEX IF NOT EXISTS idx_pages_space ON pages(space_id);

      -- proposals foreign keys
      CREATE INDEX IF NOT EXISTS idx_proposals_based_on_item ON proposals(based_on_item_id);
      CREATE INDEX IF NOT EXISTS idx_proposals_space ON proposals(space_id);

      -- remaining spaces(id) foreign keys
      CREATE INDEX IF NOT EXISTS idx_standing_orders_space ON standing_orders(space_id);
      DROP INDEX IF EXISTS idx_labels_space;
      CREATE INDEX IF NOT EXISTS idx_labels_space ON labels(space_id);
      DROP INDEX IF EXISTS idx_cycles_space;
      CREATE INDEX IF NOT EXISTS idx_cycles_space ON cycles(space_id, start_date DESC);
      CREATE INDEX IF NOT EXISTS idx_habits_space ON habits(space_id);
      CREATE INDEX IF NOT EXISTS idx_field_defs_space ON field_definitions(space_id);
      CREATE INDEX IF NOT EXISTS idx_module_configs_space_fk ON module_configs(space_id);
    `,
    run: (db) => {
      const hasLists = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lists'").get(),
      );
      if (hasLists) {
        db.exec(`
          DROP INDEX IF EXISTS idx_items_list;
          CREATE INDEX IF NOT EXISTS idx_items_list ON items(list_id);
          CREATE INDEX IF NOT EXISTS idx_lists_space_fk ON lists(space_id);
        `);
      } else {
        db.exec(`
          DROP INDEX IF EXISTS idx_items_project;
          CREATE INDEX IF NOT EXISTS idx_items_project ON items(project_id);
          CREATE INDEX IF NOT EXISTS idx_projects_space_fk ON projects(space_id);
        `);
      }
    },
  },
  {
    id: 30,
    namespace: "core",
    name: "items_updated_index",
    // Partial ordering index for filter-only item searches (`ORDER BY i.updated_at DESC, i.id ASC`),
    // mirroring `idx_pages_updated_id` so SQLite avoids full-table scans and temp B-tree sorts.
    sql: `
      CREATE INDEX IF NOT EXISTS idx_items_updated_id
        ON items(updated_at DESC, id ASC)
        WHERE deleted_at IS NULL;
    `,
  },
  {
    id: 31,
    namespace: "core",
    name: "space_lists",
    // ClickUp-style Space -> List (promotable to Project) -> Item -> Subtask hierarchy:
    // - Adds `kind` ('list' | 'project') to `projects` (existing projects default to 'project').
    // - Ensures every active Space has at least one active List (auto-creating "General"),
    //   migrating legacy `template = 'project'` Spaces with no sub-projects yet so their
    //   default List starts promoted as a Project carrying over any Space targetDate / leftAsItIsOn.
    // - Attaches any unassigned Space items (`project_id IS NULL`) to their Space's default List.
    sql: `
      ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'project'
        CHECK (kind IN ('list', 'project'));
    `,
    run: (db, nowIso) => {
      const spaces = db
        .prepare(
          `SELECT id, color, template, settings_json, created_at
           FROM spaces
           WHERE deleted_at IS NULL
           ORDER BY position ASC, created_at ASC, rowid ASC`,
        )
        .all() as Array<{
        id: string;
        color: string;
        template: string;
        settings_json: string;
        created_at: string;
      }>;

      const selectProjects = db.prepare(
        `SELECT id, slug, position, archived_at
         FROM projects
         WHERE space_id = ? AND deleted_at IS NULL
         ORDER BY (archived_at IS NOT NULL) ASC, position ASC, created_at ASC, rowid ASC`,
      );
      const countUnassignedItems = db.prepare(
        `SELECT COUNT(*) AS cnt FROM items
         WHERE space_id = ? AND project_id IS NULL AND deleted_at IS NULL`,
      );
      const slugExists = db.prepare(`SELECT 1 FROM projects WHERE space_id = ? AND slug = ?`);
      const insertProject = db.prepare(
        `INSERT INTO projects
          (id, space_id, slug, name, description, color, kind, status, target_date, position,
           settings_json, version, archived_at, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, 'General', '', ?, ?, 'active', ?, ?, ?, 1, NULL, NULL, ?, ?)`,
      );
      const attachItems = db.prepare(
        `UPDATE items SET project_id = ?
         WHERE space_id = ? AND project_id IS NULL AND deleted_at IS NULL`,
      );
      const updateSpaceSettings = db.prepare(`UPDATE spaces SET settings_json = ? WHERE id = ?`);
      const updateProjectPos = db.prepare(`UPDATE projects SET position = ? WHERE id = ?`);

      for (const space of spaces) {
        const existing = selectProjects.all(space.id) as Array<{
          id: string;
          slug: string;
          position: string;
          archived_at: string | null;
        }>;
        const activeExisting = existing.filter((p) => p.archived_at === null);
        const unassignedCount = Number(
          (countUnassignedItems.get(space.id) as { cnt: number } | undefined)?.cnt ?? 0,
        );

        let settings: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(space.settings_json);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            settings = parsed as Record<string, unknown>;
          }
        } catch {
          settings = {};
        }

        const rawTarget =
          typeof settings.targetDate === "string" &&
          /^\d{4}-\d{2}-\d{2}$/.test(settings.targetDate.trim())
            ? settings.targetDate.trim()
            : null;
        const rawLeftAsItIs =
          typeof settings.leftAsItIsOn === "string" &&
          /^\d{4}-\d{2}-\d{2}$/.test(settings.leftAsItIsOn.trim())
            ? settings.leftAsItIsOn.trim()
            : null;

        const isLegacyProjectSpace = space.template === "project" && existing.length === 0;
        const needsGeneral = activeExisting.length === 0 || unassignedCount > 0;

        if (!needsGeneral) {
          continue;
        }

        let slug = "general";
        let suffix = 2;
        while (slugExists.get(space.id, slug)) {
          slug = `general-${suffix}`;
          suffix += 1;
        }

        let position = "aV";
        const firstExistingPos = existing[0]?.position ?? null;
        if (firstExistingPos !== null) {
          try {
            position = generateOrderKeyBetween(null, firstExistingPos);
          } catch {
            const keys = generateOrderKeysBetween(null, null, existing.length + 1);
            position = keys[0] as string;
            for (let i = 0; i < existing.length; i += 1) {
              const row = existing[i];
              const key = keys[i + 1];
              if (row && key) updateProjectPos.run(key, row.id);
            }
          }
        }

        const listId = randomUUID();
        const kind = isLegacyProjectSpace ? "project" : "list";
        const targetDate = isLegacyProjectSpace ? rawTarget : null;
        const projectSettings: Record<string, unknown> =
          isLegacyProjectSpace && rawLeftAsItIs ? { leftAsItIsOn: rawLeftAsItIs } : {};

        insertProject.run(
          listId,
          space.id,
          slug,
          space.color,
          kind,
          targetDate,
          position,
          JSON.stringify(projectSettings),
          isLegacyProjectSpace ? space.created_at : nowIso,
          nowIso,
        );

        if (unassignedCount > 0) {
          attachItems.run(listId, space.id);
        }

        if (isLegacyProjectSpace && (rawTarget !== null || rawLeftAsItIs !== null)) {
          const { targetDate: _t, leftAsItIsOn: _l, ...rest } = settings;
          updateSpaceSettings.run(JSON.stringify(rest), space.id);
        }
      }
    },
  },
  {
    id: 32,
    namespace: "core",
    name: "lists_ssot",
    // Standardizes Space -> List -> Item -> Subtask as the single container model:
    // - Renames `projects` -> `lists` and `items.project_id` -> `items.list_id`, dropping
    //   project-only columns (`kind`, `status`, `target_date`).
    // - Removes legacy Space-level `targetDate` / `leftAsItIsOn` settings and upgrades
    //   saved view & smart view `projectIds` -> `listIds`.
    disableForeignKeys: true,
    sql: `
      ALTER TABLE projects RENAME TO lists;
      ALTER TABLE items RENAME COLUMN project_id TO list_id;

      CREATE TABLE lists_new (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#6366f1',
        position TEXT NOT NULL DEFAULT 'aV',
        settings_json TEXT NOT NULL DEFAULT '{}',
        version INTEGER NOT NULL DEFAULT 1,
        archived_at TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT INTO lists_new (
        id, space_id, slug, name, description, color, position,
        settings_json, version, archived_at, deleted_at, created_at, updated_at
      )
      SELECT
        id, space_id, slug, name, description, color, position,
        settings_json, version, archived_at, deleted_at, created_at, updated_at
      FROM lists;

      DROP TABLE lists;
      ALTER TABLE lists_new RENAME TO lists;

      DROP INDEX IF EXISTS idx_projects_space_pos;
      DROP INDEX IF EXISTS idx_projects_space_slug;
      DROP INDEX IF EXISTS idx_projects_space_fk;
      DROP INDEX IF EXISTS idx_items_project;

      CREATE INDEX idx_lists_space_pos
        ON lists(space_id, position) WHERE deleted_at IS NULL;
      CREATE UNIQUE INDEX idx_lists_space_slug
        ON lists(space_id, slug) WHERE deleted_at IS NULL;
      CREATE INDEX idx_lists_space_fk
        ON lists(space_id);
      CREATE INDEX idx_items_list
        ON items(list_id);
    `,
    run: (db) => {
      const spaceRows = db.prepare("SELECT id, settings_json FROM spaces").all() as Array<{
        id: string;
        settings_json: string;
      }>;
      const updateSpace = db.prepare("UPDATE spaces SET settings_json = ? WHERE id = ?");
      for (const row of spaceRows) {
        let parsed: Record<string, unknown> | null = null;
        try {
          const raw = JSON.parse(row.settings_json);
          if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            parsed = raw as Record<string, unknown>;
          }
        } catch {
          parsed = null;
        }
        if (!parsed) continue;
        let changed = false;
        if ("targetDate" in parsed) {
          delete parsed.targetDate;
          changed = true;
        }
        if ("leftAsItIsOn" in parsed) {
          delete parsed.leftAsItIsOn;
          changed = true;
        }
        if (Array.isArray(parsed.savedViews)) {
          parsed.savedViews = parsed.savedViews.map((v) => {
            if (!v || typeof v !== "object" || Array.isArray(v)) return v;
            const rec = { ...(v as Record<string, unknown>) };
            if ("projectIds" in rec) {
              if (rec.listIds === undefined) rec.listIds = rec.projectIds;
              delete rec.projectIds;
              changed = true;
            }
            return rec;
          });
        }
        if (changed) {
          updateSpace.run(JSON.stringify(parsed), row.id);
        }
      }

      const listRows = db.prepare("SELECT id, settings_json FROM lists").all() as Array<{
        id: string;
        settings_json: string;
      }>;
      const updateListSettings = db.prepare("UPDATE lists SET settings_json = ? WHERE id = ?");
      for (const row of listRows) {
        try {
          const raw = JSON.parse(row.settings_json);
          if (raw && typeof raw === "object" && !Array.isArray(raw) && "leftAsItIsOn" in raw) {
            const rec = { ...(raw as Record<string, unknown>) };
            delete rec.leftAsItIsOn;
            updateListSettings.run(JSON.stringify(rec), row.id);
          }
        } catch {
          // Ignore malformed settings JSON
        }
      }

      const smartViewsRow = db
        .prepare("SELECT value_json FROM app_state WHERE key = 'smart_views'")
        .get() as { value_json: string } | undefined;
      if (smartViewsRow) {
        try {
          const raw = JSON.parse(smartViewsRow.value_json);
          if (Array.isArray(raw)) {
            let changed = false;
            const next = raw.map((sv) => {
              if (!sv || typeof sv !== "object" || Array.isArray(sv)) return sv;
              const rec = { ...(sv as Record<string, unknown>) };
              if (rec.filter && typeof rec.filter === "object" && !Array.isArray(rec.filter)) {
                const filter = { ...(rec.filter as Record<string, unknown>) };
                if ("projectIds" in filter) {
                  if (filter.listIds === undefined) filter.listIds = filter.projectIds;
                  delete filter.projectIds;
                  changed = true;
                }
                rec.filter = filter;
              }
              return rec;
            });
            if (changed) {
              db.prepare("UPDATE app_state SET value_json = ? WHERE key = 'smart_views'").run(
                JSON.stringify(next),
              );
            }
          }
        } catch {
          // Ignore malformed smart_views JSON
        }
      }
    },
  },
  {
    id: 33,
    namespace: "core",
    name: "strict_space_root",
    // Enforces strict Space -> List -> Item -> Subtask, Space -> (optional List) -> Page,
    // and Space -> Habit hierarchy at the SQLite schema level:
    // - Migrates any existing space_id IS NULL items, pages, and habits into an active "Personal"
    //   Space (creating it with General + Inbox lists if needed, and pinning agents off on the
    //   newly created Space when global agents mode is 'per_space' so closed content never leaks).
    // - Persists app_state["inbox_list_id"] pointing to the Inbox list when created or matched.
    // - Rebuilds `items` (`space_id NOT NULL`, `list_id NOT NULL`), `pages` (`space_id NOT NULL`,
    //   new optional `list_id`), and `habits` (`space_id NOT NULL`) with all indexes & FTS5 triggers.
    disableForeignKeys: true,
    run: (db, nowIso) => {
      const existingSpaceIds = new Set(
        (db.prepare("SELECT id FROM spaces").all() as Array<{ id: string }>).map((r) => r.id),
      );
      const orphanItemCount = Number(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM items
               WHERE space_id IS NULL OR space_id NOT IN (SELECT id FROM spaces)`,
            )
            .get() as { cnt: number }
        ).cnt ?? 0,
      );
      const orphanPageCount = Number(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM pages
               WHERE space_id IS NULL OR space_id NOT IN (SELECT id FROM spaces)`,
            )
            .get() as { cnt: number }
        ).cnt ?? 0,
      );
      const orphanHabitCount = Number(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM habits
               WHERE space_id IS NULL OR space_id NOT IN (SELECT id FROM spaces)`,
            )
            .get() as { cnt: number }
        ).cnt ?? 0,
      );

      const hasInboxSetting = Boolean(
        db.prepare("SELECT 1 FROM app_state WHERE key = 'inbox_list_id'").get(),
      );

      const generateUniqueListSlug = (spaceId: string, base: string): string => {
        let slug = base;
        let suffix = 2;
        while (
          db.prepare("SELECT 1 FROM lists WHERE space_id = ? AND slug = ?").get(spaceId, slug)
        ) {
          slug = `${base}-${suffix}`;
          suffix += 1;
        }
        return slug;
      };

      const insertListRow = (
        spaceId: string,
        name: string,
        baseSlug: string,
        color: string,
        position: string,
        deletedAt: string | null = null,
      ): string => {
        const id = randomUUID();
        const slug = generateUniqueListSlug(spaceId, baseSlug);
        db.prepare(
          `INSERT INTO lists
            (id, space_id, slug, name, description, color, position,
             settings_json, version, archived_at, deleted_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, '', ?, ?, '{}', 1, NULL, ?, ?, ?)`,
        ).run(id, spaceId, slug, name, color, position, deletedAt, nowIso, nowIso);
        return id;
      };

      const ensurePersonalSpaceAndLists = (): {
        spaceId: string;
        generalListId: string;
        inboxListId: string;
        createdSpace: boolean;
      } => {
        const existingPersonal = db
          .prepare(
            `SELECT id, color FROM spaces
             WHERE deleted_at IS NULL AND archived_at IS NULL
               AND (slug = 'personal' OR LOWER(TRIM(name)) = 'personal')
             ORDER BY position ASC, created_at ASC, rowid ASC
             LIMIT 1`,
          )
          .get() as { id: string; color: string } | undefined;

        let spaceId: string;
        let spaceColor: string;
        let createdSpace = false;

        if (existingPersonal) {
          spaceId = existingPersonal.id;
          spaceColor = existingPersonal.color;
        } else {
          createdSpace = true;
          spaceId = randomUUID();
          spaceColor = "#10b981";
          let slug = "personal";
          let suffix = 2;
          while (db.prepare("SELECT 1 FROM spaces WHERE slug = ?").get(slug)) {
            slug = `personal-${suffix}`;
            suffix += 1;
          }
          const nextPos = Number(
            (
              db
                .prepare(
                  "SELECT COALESCE(MAX(position) + 1, 0) AS next_pos FROM spaces WHERE deleted_at IS NULL",
                )
                .get() as { next_pos: number }
            ).next_pos ?? 0,
          );
          db.prepare(
            `INSERT INTO spaces
              (id, slug, name, description, icon, color, template, repo_path, position,
               settings_json, version, archived_at, deleted_at, created_at, updated_at)
             VALUES (?, ?, 'Personal', 'Everyday goals, life admin, habits, and notes.',
                     'sun', ?, 'life_area', NULL, ?, '{}', 1, NULL, NULL, ?, ?)`,
          ).run(spaceId, slug, spaceColor, nextPos, nowIso, nowIso);
          existingSpaceIds.add(spaceId);

          const defaultStatuses: Array<[string, string, string, number, number]> = [
            ["backlog", "Backlog", "#94a3b8", 0, 0],
            ["todo", "To do", "#6366f1", 1, 1],
            ["in_progress", "In Progress", "#f59e0b", 2, 0],
            ["done", "Done", "#10b981", 3, 0],
            ["canceled", "Canceled", "#9ca3af", 4, 0],
          ];
          const insertStatus = db.prepare(
            `INSERT INTO statuses (id, space_id, "group", name, color, position, is_default)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const [group, name, color, pos, isDefault] of defaultStatuses) {
            insertStatus.run(randomUUID(), spaceId, group, name, color, pos, isDefault);
          }

          // Preserve agent isolation: if global agents mode is 'per_space', pin the newly created
          // Personal Space off so previously hidden No-Space content never opens to agents.
          const globalAgents = db
            .prepare(
              "SELECT global_mode FROM module_configs WHERE module_id = 'agents' AND space_id IS NULL",
            )
            .get() as { global_mode: string | null } | undefined;
          if (globalAgents?.global_mode === "per_space") {
            db.prepare(
              `INSERT INTO module_configs
                (id, module_id, space_id, global_mode, space_enabled, settings_json, updated_at)
               VALUES (?, 'agents', ?, NULL, 0, '{}', ?)`,
            ).run(randomUUID(), spaceId, nowIso);
          }
        }

        const lists = db
          .prepare(
            `SELECT id, slug, name, position FROM lists
             WHERE space_id = ? AND deleted_at IS NULL AND archived_at IS NULL
             ORDER BY position ASC, created_at ASC, rowid ASC`,
          )
          .all(spaceId) as Array<{ id: string; slug: string; name: string; position: string }>;

        let generalList = lists.find(
          (l) => l.slug !== "inbox" && l.name.trim().toLowerCase() !== "inbox",
        );
        const inboxList = lists.find(
          (l) => l.slug === "inbox" || l.name.trim().toLowerCase() === "inbox",
        );

        let generalListId: string;
        if (generalList) {
          generalListId = generalList.id;
        } else {
          const firstPos = lists[0]?.position ?? null;
          let pos = "aV";
          if (firstPos) {
            try {
              pos = generateOrderKeyBetween(null, firstPos);
            } catch {
              pos = "a0";
            }
          }
          generalListId = insertListRow(spaceId, "General", "general", spaceColor, pos);
          generalList = { id: generalListId, slug: "general", name: "General", position: pos };
        }

        let inboxListId: string;
        if (inboxList) {
          inboxListId = inboxList.id;
        } else {
          const lastPosRow = db
            .prepare(
              `SELECT position FROM lists
               WHERE space_id = ? AND deleted_at IS NULL
               ORDER BY position DESC LIMIT 1`,
            )
            .get(spaceId) as { position: string } | undefined;
          let pos = "aW";
          try {
            pos = generateOrderKeyBetween(lastPosRow?.position ?? null, null);
          } catch {
            pos = "aW";
          }
          inboxListId = insertListRow(spaceId, "Inbox", "inbox", "#6366f1", pos);
        }

        return { spaceId, generalListId, inboxListId, createdSpace };
      };

      if (orphanItemCount > 0 || orphanPageCount > 0 || orphanHabitCount > 0) {
        const {
          spaceId: personalSpaceId,
          generalListId,
          inboxListId,
        } = ensurePersonalSpaceAndLists();

        if (!hasInboxSetting) {
          db.prepare(
            `INSERT INTO app_state (key, value_json, updated_at)
             VALUES ('inbox_list_id', ?, ?)
             ON CONFLICT(key) DO NOTHING`,
          ).run(JSON.stringify(inboxListId), nowIso);
        }

        if (orphanItemCount > 0) {
          const personalStatuses = db
            .prepare(
              `SELECT id, "group", is_default FROM statuses
               WHERE space_id = ?
               ORDER BY is_default DESC, position ASC`,
            )
            .all(personalSpaceId) as Array<{ id: string; group: string; is_default: number }>;
          const personalStatusIds = new Set(personalStatuses.map((s) => s.id));
          const defaultOpenStatusId =
            personalStatuses.find((s) => s.is_default === 1)?.id ??
            personalStatuses.find((s) => s.group !== "done" && s.group !== "canceled")?.id ??
            personalStatuses[0]?.id ??
            null;
          const doneStatusId =
            personalStatuses.find((s) => s.group === "done")?.id ?? defaultOpenStatusId;

          const orphanItems = db
            .prepare(
              `SELECT id, type, status_id, scheduled_for, waiting_on, completed_at, deleted_at
               FROM items
               WHERE space_id IS NULL OR space_id NOT IN (SELECT id FROM spaces)`,
            )
            .all() as Array<{
            id: string;
            type: string;
            status_id: string | null;
            scheduled_for: string | null;
            waiting_on: string | null;
            completed_at: string | null;
            deleted_at: string | null;
          }>;
          const updateOrphanItem = db.prepare(
            `UPDATE items SET space_id = ?, list_id = ?, type = ?, status_id = ? WHERE id = ?`,
          );
          const migratedItemTargets = new Map<
            string,
            { statusId: string | null; listId: string; type: string }
          >();
          for (const it of orphanItems) {
            const isIntake =
              it.type === "intake" &&
              (it.deleted_at !== null || (it.scheduled_for === null && it.waiting_on !== "date"));
            const targetListId = isIntake ? inboxListId : generalListId;
            const targetType = it.type === "intake" ? "task" : it.type;
            const targetStatusId =
              it.status_id && personalStatusIds.has(it.status_id)
                ? it.status_id
                : it.completed_at !== null
                  ? doneStatusId
                  : defaultOpenStatusId;
            updateOrphanItem.run(personalSpaceId, targetListId, targetType, targetStatusId, it.id);
            migratedItemTargets.set(it.id, {
              statusId: targetStatusId,
              listId: targetListId,
              type: targetType,
            });
          }

          // Remap legacy No-Space item event patches to the migrated Personal Space so
          // Undo/Redo across the upgrade boundary (e.g. v1.7.0 -> strict Space root) stays conflict-free.
          const legacyNullSpaceEvents = db
            .prepare(
              `SELECT seq, entity_id, patch_before_json, patch_after_json
               FROM event_log
               WHERE entity_type = 'item'
                 AND (patch_before_json LIKE '%"spaceId":null%' OR patch_after_json LIKE '%"spaceId":null%')`,
            )
            .all() as Array<{
            seq: number;
            entity_id: string;
            patch_before_json: string | null;
            patch_after_json: string | null;
          }>;
          if (legacyNullSpaceEvents.length > 0) {
            const rewritePatch = (
              rawJson: string | null,
              entityId: string,
              isAfter: boolean,
            ): { json: string | null; changed: boolean } => {
              if (!rawJson?.includes('"spaceId":null')) {
                return { json: rawJson, changed: false };
              }
              try {
                const parsed = JSON.parse(rawJson) as Record<string, unknown> | null;
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                  return { json: rawJson, changed: false };
                }
                if (parsed.spaceId !== null) {
                  return { json: rawJson, changed: false };
                }
                const next: Record<string, unknown> = { ...parsed, spaceId: personalSpaceId };
                const migrated = migratedItemTargets.get(entityId);
                if ("statusId" in next && next.statusId === null) {
                  const isDone =
                    typeof next.completedAt === "string" && next.completedAt.length > 0;
                  next.statusId =
                    (isAfter && migrated ? migrated.statusId : null) ??
                    (isDone ? doneStatusId : defaultOpenStatusId);
                }
                if (next.type === "intake") {
                  next.type = "task";
                }
                if ("listId" in next && next.listId === null) {
                  next.listId = (isAfter && migrated ? migrated.listId : null) ?? generalListId;
                }
                if ("projectId" in next && next.projectId === null) {
                  delete next.projectId;
                  if (!("listId" in next)) {
                    next.listId = (isAfter && migrated ? migrated.listId : null) ?? generalListId;
                  }
                }
                return { json: JSON.stringify(next), changed: true };
              } catch {
                return { json: rawJson, changed: false };
              }
            };
            const updateEventStmt = db.prepare(
              `UPDATE event_log SET patch_before_json = ?, patch_after_json = ? WHERE seq = ?`,
            );
            for (const ev of legacyNullSpaceEvents) {
              const nextBefore = rewritePatch(ev.patch_before_json, ev.entity_id, false);
              const nextAfter = rewritePatch(ev.patch_after_json, ev.entity_id, true);
              if (nextBefore.changed || nextAfter.changed) {
                updateEventStmt.run(nextBefore.json, nextAfter.json, ev.seq);
              }
            }
          }
        }

        if (orphanPageCount > 0) {
          // Deduplicate active daily_log pages that would collide with an existing daily_log
          // in Personal on the same date_key by merging their content cleanly before moving.
          const orphanDailyLogs = db
            .prepare(
              `SELECT id, date_key, content_md
               FROM pages
               WHERE (space_id IS NULL OR space_id NOT IN (SELECT id FROM spaces))
                 AND kind = 'daily_log'
                 AND date_key IS NOT NULL
                 AND deleted_at IS NULL`,
            )
            .all() as Array<{ id: string; date_key: string; content_md: string }>;
          const findCollision = db.prepare(
            `SELECT id, content_md FROM pages
             WHERE space_id = ? AND kind = 'daily_log' AND date_key = ? AND deleted_at IS NULL`,
          );
          const mergeDailyLog = db.prepare(
            `UPDATE pages SET content_md = ?, version = version + 1, updated_at = ? WHERE id = ?`,
          );
          const softDeleteDup = db.prepare(
            `UPDATE pages SET deleted_at = ?, updated_at = ? WHERE id = ?`,
          );
          const seenDateKeys = new Map<string, { id: string; content_md: string }>();
          for (const orphan of orphanDailyLogs) {
            const existing =
              seenDateKeys.get(orphan.date_key) ??
              (findCollision.get(personalSpaceId, orphan.date_key) as
                | { id: string; content_md: string }
                | undefined);
            if (existing) {
              const incoming = orphan.content_md.trim();
              if (incoming.length > 0) {
                const merged = existing.content_md.trim()
                  ? `${existing.content_md.trimEnd()}\n\n---\n\n${incoming}`
                  : orphan.content_md;
                mergeDailyLog.run(merged, nowIso, existing.id);
                existing.content_md = merged;
              }
              softDeleteDup.run(nowIso, nowIso, orphan.id);
            } else {
              seenDateKeys.set(orphan.date_key, { id: orphan.id, content_md: orphan.content_md });
            }
          }

          db.prepare(
            `UPDATE pages SET space_id = ?
             WHERE space_id IS NULL OR space_id NOT IN (SELECT id FROM spaces)`,
          ).run(personalSpaceId);
        }

        if (orphanHabitCount > 0) {
          db.prepare(
            `UPDATE habits SET space_id = ?
             WHERE space_id IS NULL OR space_id NOT IN (SELECT id FROM spaces)`,
          ).run(personalSpaceId);
        }
      } else if (!hasInboxSetting) {
        // No orphan entities existed; if an active Personal Space already has an active Inbox list,
        // connect inbox_list_id to it automatically without creating any unexpected Space or List.
        const personalInbox = db
          .prepare(
            `SELECT l.id
             FROM lists l
             JOIN spaces s ON s.id = l.space_id
             WHERE s.deleted_at IS NULL AND s.archived_at IS NULL
               AND (s.slug = 'personal' OR LOWER(TRIM(s.name)) = 'personal')
               AND l.deleted_at IS NULL AND l.archived_at IS NULL
               AND (l.slug = 'inbox' OR LOWER(TRIM(l.name)) = 'inbox')
             ORDER BY l.position ASC, l.created_at ASC
             LIMIT 1`,
          )
          .get() as { id: string } | undefined;
        if (personalInbox) {
          db.prepare(
            `INSERT INTO app_state (key, value_json, updated_at)
             VALUES ('inbox_list_id', ?, ?)
             ON CONFLICT(key) DO NOTHING`,
          ).run(JSON.stringify(personalInbox.id), nowIso);
        }
      }

      // Safety net: ensure EVERY item (including soft-deleted items & items in soft-deleted Spaces)
      // has a valid list_id in its own Space, and normalize any leftover type = 'intake' to 'task'.
      const itemsNeedingList = db
        .prepare(
          `SELECT i.id, i.space_id
           FROM items i
           LEFT JOIN lists l ON l.id = i.list_id
           WHERE i.list_id IS NULL OR l.id IS NULL OR l.space_id != i.space_id`,
        )
        .all() as Array<{ id: string; space_id: string }>;
      if (itemsNeedingList.length > 0) {
        const listForSpaceCache = new Map<string, string>();
        const findListForSpace = db.prepare(
          `SELECT id FROM lists
           WHERE space_id = ?
           ORDER BY (deleted_at IS NOT NULL) ASC, (archived_at IS NOT NULL) ASC, position ASC, created_at ASC, rowid ASC
           LIMIT 1`,
        );
        const getSpaceMeta = db.prepare("SELECT color, deleted_at FROM spaces WHERE id = ?");
        const attachList = db.prepare("UPDATE items SET list_id = ? WHERE id = ?");
        for (const row of itemsNeedingList) {
          let targetListId = listForSpaceCache.get(row.space_id);
          if (!targetListId) {
            const found = findListForSpace.get(row.space_id) as { id: string } | undefined;
            if (found) {
              targetListId = found.id;
            } else {
              const sp = getSpaceMeta.get(row.space_id) as
                | { color: string; deleted_at: string | null }
                | undefined;
              targetListId = insertListRow(
                row.space_id,
                "General",
                "general",
                sp?.color ?? "#6366f1",
                "aV",
                sp?.deleted_at ?? null,
              );
            }
            listForSpaceCache.set(row.space_id, targetListId);
          }
          attachList.run(targetListId, row.id);
        }
      }
      db.exec("UPDATE items SET type = 'task' WHERE type = 'intake';");

      // Rebuild items (space_id NOT NULL, list_id NOT NULL), pages (space_id NOT NULL + list_id),
      // and habits (space_id NOT NULL), preserving rowids, indexes, and FTS5 triggers.
      db.exec(`
        DROP TRIGGER IF EXISTS items_ai;
        DROP TRIGGER IF EXISTS items_ad;
        DROP TRIGGER IF EXISTS items_au;

        CREATE TABLE items_new (
          id TEXT PRIMARY KEY,
          space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
          type TEXT NOT NULL DEFAULT 'task'
            CHECK (type IN ('task', 'intake', 'goal', 'habit')),
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          status_id TEXT REFERENCES statuses(id) ON DELETE RESTRICT,
          priority TEXT NOT NULL DEFAULT 'none'
            CHECK (priority IN ('none', 'low', 'medium', 'high', 'urgent')),
          waiting_on TEXT
            CHECK (waiting_on IS NULL OR waiting_on IN ('me', 'agent', 'other', 'date')),
          waiting_note TEXT,
          agent_ref TEXT,
          repeat_rule_json TEXT,
          list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
          cycle_id TEXT REFERENCES cycles(id) ON DELETE SET NULL,
          label_ids_json TEXT NOT NULL DEFAULT '[]',
          blocked_by_ids_json TEXT NOT NULL DEFAULT '[]',
          scheduled_for TEXT,
          due_at TEXT,
          estimated_minutes INTEGER
            CHECK (estimated_minutes IS NULL OR estimated_minutes BETWEEN 1 AND 480),
          day_slot TEXT
            CHECK (day_slot IS NULL OR day_slot IN ('morning', 'afternoon', 'evening')),
          parent_id TEXT REFERENCES items(id) ON DELETE SET NULL,
          position TEXT NOT NULL DEFAULT 'aV',
          sibling_position TEXT,
          fields_json TEXT NOT NULL DEFAULT '{}',
          meta_json TEXT NOT NULL DEFAULT '{}',
          source TEXT NOT NULL DEFAULT 'user'
            CHECK (source IN ('user', 'agent', 'sense')),
          external_ref TEXT,
          version INTEGER NOT NULL DEFAULT 1,
          completed_at TEXT,
          archived_at TEXT,
          deleted_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        INSERT INTO items_new (
          rowid, id, space_id, type, title, description, status_id, priority,
          waiting_on, waiting_note, agent_ref, repeat_rule_json, list_id, cycle_id,
          label_ids_json, blocked_by_ids_json, scheduled_for, due_at,
          estimated_minutes, day_slot, parent_id, position, sibling_position,
          fields_json, meta_json, source, external_ref, version,
          completed_at, archived_at, deleted_at, created_at, updated_at
        )
        SELECT
          rowid, id, space_id, type, title, description, status_id, priority,
          waiting_on, waiting_note, agent_ref, repeat_rule_json, list_id, cycle_id,
          label_ids_json, blocked_by_ids_json, scheduled_for, due_at,
          estimated_minutes, day_slot, parent_id, position, sibling_position,
          fields_json, meta_json, source, external_ref, version,
          completed_at, archived_at, deleted_at, created_at, updated_at
        FROM items;

        DROP TABLE items;
        ALTER TABLE items_new RENAME TO items;

        CREATE INDEX idx_items_space_status_pos
          ON items(space_id, status_id, position) WHERE deleted_at IS NULL;
        CREATE INDEX idx_items_scheduled
          ON items(scheduled_for) WHERE deleted_at IS NULL AND archived_at IS NULL;
        CREATE INDEX idx_items_list_intake
          ON items(list_id, scheduled_for) WHERE deleted_at IS NULL AND archived_at IS NULL AND completed_at IS NULL;
        CREATE UNIQUE INDEX idx_items_external_ref
          ON items(source, external_ref) WHERE external_ref IS NOT NULL AND deleted_at IS NULL;
        CREATE INDEX idx_items_waiting_on
          ON items(waiting_on) WHERE deleted_at IS NULL AND archived_at IS NULL AND completed_at IS NULL;
        CREATE INDEX idx_items_parent ON items(parent_id);
        CREATE INDEX idx_items_status_id ON items(status_id);
        CREATE INDEX idx_items_cycle ON items(cycle_id);
        CREATE INDEX idx_items_space_id ON items(space_id);
        CREATE INDEX idx_items_list ON items(list_id);
        CREATE INDEX idx_items_has_blockers
          ON items(id) WHERE deleted_at IS NULL AND blocked_by_ids_json != '[]';
        CREATE INDEX idx_items_completed_at
          ON items(completed_at)
          WHERE deleted_at IS NULL AND archived_at IS NULL AND completed_at IS NOT NULL;
        CREATE INDEX idx_items_due_at
          ON items(due_at)
          WHERE deleted_at IS NULL AND archived_at IS NULL AND due_at IS NOT NULL;
        CREATE INDEX idx_items_archived_at
          ON items(archived_at DESC)
          WHERE deleted_at IS NULL AND archived_at IS NOT NULL;
        CREATE INDEX idx_items_deleted_at
          ON items(deleted_at DESC)
          WHERE deleted_at IS NOT NULL;
        CREATE INDEX idx_items_open_agent_ref
          ON items(updated_at DESC)
          WHERE deleted_at IS NULL AND archived_at IS NULL AND completed_at IS NULL
            AND agent_ref IS NOT NULL AND TRIM(agent_ref) != '';
        CREATE INDEX idx_items_parent_sibling_pos
          ON items(parent_id, sibling_position)
          WHERE deleted_at IS NULL AND parent_id IS NOT NULL;
        CREATE INDEX idx_items_updated_id
          ON items(updated_at DESC, id ASC)
          WHERE deleted_at IS NULL;

        CREATE TRIGGER items_ai AFTER INSERT ON items BEGIN
          INSERT INTO items_fts(rowid, title, description)
          VALUES (new.rowid, new.title, new.description);
        END;

        CREATE TRIGGER items_ad AFTER DELETE ON items BEGIN
          INSERT INTO items_fts(items_fts, rowid, title, description)
          VALUES ('delete', old.rowid, old.title, old.description);
        END;

        CREATE TRIGGER items_au AFTER UPDATE OF title, description ON items
        WHEN old.title IS NOT new.title OR old.description IS NOT new.description BEGIN
          INSERT INTO items_fts(items_fts, rowid, title, description)
          VALUES ('delete', old.rowid, old.title, old.description);
          INSERT INTO items_fts(rowid, title, description)
          VALUES (new.rowid, new.title, new.description);
        END;

        INSERT INTO items_fts(items_fts) VALUES('rebuild');

        DROP TRIGGER IF EXISTS pages_ai;
        DROP TRIGGER IF EXISTS pages_ad;
        DROP TRIGGER IF EXISTS pages_au;

        CREATE TABLE pages_new (
          id TEXT PRIMARY KEY,
          space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
          list_id TEXT REFERENCES lists(id) ON DELETE SET NULL,
          kind TEXT NOT NULL DEFAULT 'doc' CHECK (kind IN ('doc', 'daily_log')),
          date_key TEXT,
          title TEXT NOT NULL,
          content_md TEXT NOT NULL DEFAULT '',
          linked_item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
          version INTEGER NOT NULL DEFAULT 1,
          deleted_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        INSERT INTO pages_new (
          rowid, id, space_id, list_id, kind, date_key, title, content_md,
          linked_item_id, version, deleted_at, created_at, updated_at
        )
        SELECT
          rowid, id, space_id, NULL, kind, date_key, title, content_md,
          linked_item_id, version, deleted_at, created_at, updated_at
        FROM pages;

        DROP TABLE pages;
        ALTER TABLE pages_new RENAME TO pages;

        CREATE INDEX idx_pages_space ON pages(space_id);
        CREATE INDEX idx_pages_list ON pages(list_id);
        CREATE INDEX idx_pages_linked_item ON pages(linked_item_id);
        CREATE UNIQUE INDEX idx_pages_daily_unique
          ON pages(space_id, date_key)
          WHERE kind = 'daily_log' AND date_key IS NOT NULL AND deleted_at IS NULL;
        CREATE INDEX idx_pages_space_updated
          ON pages(space_id, updated_at DESC)
          WHERE deleted_at IS NULL;
        CREATE INDEX idx_pages_deleted_at
          ON pages(deleted_at DESC)
          WHERE deleted_at IS NOT NULL;
        CREATE INDEX idx_pages_updated_id
          ON pages(updated_at DESC, id ASC)
          WHERE deleted_at IS NULL;
        CREATE INDEX idx_pages_space_updated_id
          ON pages(space_id, updated_at DESC, id ASC)
          WHERE deleted_at IS NULL;

        CREATE TRIGGER pages_ai AFTER INSERT ON pages BEGIN
          INSERT INTO pages_fts(rowid, title, content_md)
          VALUES (new.rowid, new.title, new.content_md);
        END;

        CREATE TRIGGER pages_ad AFTER DELETE ON pages BEGIN
          INSERT INTO pages_fts(pages_fts, rowid, title, content_md)
          VALUES ('delete', old.rowid, old.title, old.content_md);
        END;

        CREATE TRIGGER pages_au AFTER UPDATE OF title, content_md ON pages
        WHEN old.title IS NOT new.title OR old.content_md IS NOT new.content_md BEGIN
          INSERT INTO pages_fts(pages_fts, rowid, title, content_md)
          VALUES ('delete', old.rowid, old.title, old.content_md);
          INSERT INTO pages_fts(rowid, title, content_md)
          VALUES (new.rowid, new.title, new.content_md);
        END;

        INSERT INTO pages_fts(pages_fts) VALUES('rebuild');

        CREATE TABLE habits_new (
          id TEXT PRIMARY KEY,
          space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          cadence TEXT NOT NULL DEFAULT 'daily'
            CHECK (cadence IN ('daily', 'weekdays', 'weekly')),
          target_per_week INTEGER NOT NULL DEFAULT 7
            CHECK (target_per_week BETWEEN 1 AND 7),
          target_history_json TEXT NOT NULL DEFAULT '[]',
          position TEXT NOT NULL DEFAULT '',
          breaks_json TEXT NOT NULL DEFAULT '[]',
          daily_target REAL CHECK (daily_target IS NULL OR daily_target > 0),
          unit TEXT NOT NULL DEFAULT '',
          color TEXT NOT NULL DEFAULT '#10b981',
          archived_at TEXT,
          deleted_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        INSERT INTO habits_new (
          id, space_id, title, description, cadence, target_per_week,
          target_history_json, position, breaks_json, daily_target, unit,
          color, archived_at, deleted_at, created_at, updated_at
        )
        SELECT
          id, space_id, title, description, cadence, target_per_week,
          target_history_json, position, breaks_json, daily_target, unit,
          color, archived_at, deleted_at, created_at, updated_at
        FROM habits;

        DROP TABLE habits;
        ALTER TABLE habits_new RENAME TO habits;

        CREATE INDEX idx_habits_space ON habits(space_id);
        CREATE INDEX idx_habits_active
          ON habits(space_id) WHERE deleted_at IS NULL AND archived_at IS NULL;
        CREATE INDEX idx_habits_deleted_at
          ON habits(deleted_at DESC) WHERE deleted_at IS NOT NULL;
      `);
    },
  },
  {
    namespace: "core",
    id: 34,
    name: "wider_estimated_minutes",
    disableForeignKeys: true,
    sql: `
      DROP TRIGGER IF EXISTS items_ai;
      DROP TRIGGER IF EXISTS items_ad;
      DROP TRIGGER IF EXISTS items_au;

      CREATE TABLE items_new (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        type TEXT NOT NULL DEFAULT 'task'
          CHECK (type IN ('task', 'intake', 'goal', 'habit')),
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status_id TEXT REFERENCES statuses(id) ON DELETE RESTRICT,
        priority TEXT NOT NULL DEFAULT 'none'
          CHECK (priority IN ('none', 'low', 'medium', 'high', 'urgent')),
        waiting_on TEXT
          CHECK (waiting_on IS NULL OR waiting_on IN ('me', 'agent', 'other', 'date')),
        waiting_note TEXT,
        agent_ref TEXT,
        repeat_rule_json TEXT,
        list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
        cycle_id TEXT REFERENCES cycles(id) ON DELETE SET NULL,
        label_ids_json TEXT NOT NULL DEFAULT '[]',
        blocked_by_ids_json TEXT NOT NULL DEFAULT '[]',
        scheduled_for TEXT,
        due_at TEXT,
        estimated_minutes INTEGER
          CHECK (estimated_minutes IS NULL OR estimated_minutes BETWEEN 1 AND 24000),
        day_slot TEXT
          CHECK (day_slot IS NULL OR day_slot IN ('morning', 'afternoon', 'evening')),
        parent_id TEXT REFERENCES items(id) ON DELETE SET NULL,
        position TEXT NOT NULL DEFAULT 'aV',
        sibling_position TEXT,
        fields_json TEXT NOT NULL DEFAULT '{}',
        meta_json TEXT NOT NULL DEFAULT '{}',
        source TEXT NOT NULL DEFAULT 'user'
          CHECK (source IN ('user', 'agent', 'sense')),
        external_ref TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        completed_at TEXT,
        archived_at TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT INTO items_new (
        rowid, id, space_id, type, title, description, status_id, priority,
        waiting_on, waiting_note, agent_ref, repeat_rule_json, list_id, cycle_id,
        label_ids_json, blocked_by_ids_json, scheduled_for, due_at,
        estimated_minutes, day_slot, parent_id, position, sibling_position,
        fields_json, meta_json, source, external_ref, version,
        completed_at, archived_at, deleted_at, created_at, updated_at
      )
      SELECT
        rowid, id, space_id, type, title, description, status_id, priority,
        waiting_on, waiting_note, agent_ref, repeat_rule_json, list_id, cycle_id,
        label_ids_json, blocked_by_ids_json, scheduled_for, due_at,
        estimated_minutes, day_slot, parent_id, position, sibling_position,
        fields_json, meta_json, source, external_ref, version,
        completed_at, archived_at, deleted_at, created_at, updated_at
      FROM items;

      DROP TABLE items;
      ALTER TABLE items_new RENAME TO items;

      CREATE INDEX idx_items_space_status_pos
        ON items(space_id, status_id, position) WHERE deleted_at IS NULL;
      CREATE INDEX idx_items_scheduled
        ON items(scheduled_for) WHERE deleted_at IS NULL AND archived_at IS NULL;
      CREATE INDEX idx_items_list_intake
        ON items(list_id, scheduled_for) WHERE deleted_at IS NULL AND archived_at IS NULL AND completed_at IS NULL;
      CREATE UNIQUE INDEX idx_items_external_ref
        ON items(source, external_ref) WHERE external_ref IS NOT NULL AND deleted_at IS NULL;
      CREATE INDEX idx_items_waiting_on
        ON items(waiting_on) WHERE deleted_at IS NULL AND archived_at IS NULL AND completed_at IS NULL;
      CREATE INDEX idx_items_parent ON items(parent_id);
      CREATE INDEX idx_items_status_id ON items(status_id);
      CREATE INDEX idx_items_cycle ON items(cycle_id);
      CREATE INDEX idx_items_space_id ON items(space_id);
      CREATE INDEX idx_items_list ON items(list_id);
      CREATE INDEX idx_items_has_blockers
        ON items(id) WHERE deleted_at IS NULL AND blocked_by_ids_json != '[]';
      CREATE INDEX idx_items_completed_at
        ON items(completed_at)
        WHERE deleted_at IS NULL AND archived_at IS NULL AND completed_at IS NOT NULL;
      CREATE INDEX idx_items_due_at
        ON items(due_at)
        WHERE deleted_at IS NULL AND archived_at IS NULL AND due_at IS NOT NULL;
      CREATE INDEX idx_items_archived_at
        ON items(archived_at DESC)
        WHERE deleted_at IS NULL AND archived_at IS NOT NULL;
      CREATE INDEX idx_items_deleted_at
        ON items(deleted_at DESC)
        WHERE deleted_at IS NOT NULL;
      CREATE INDEX idx_items_open_agent_ref
        ON items(updated_at DESC)
        WHERE deleted_at IS NULL AND archived_at IS NULL AND completed_at IS NULL
          AND agent_ref IS NOT NULL AND TRIM(agent_ref) != '';
      CREATE INDEX idx_items_parent_sibling_pos
        ON items(parent_id, sibling_position)
        WHERE deleted_at IS NULL AND parent_id IS NOT NULL;
      CREATE INDEX idx_items_updated_id
        ON items(updated_at DESC, id ASC)
        WHERE deleted_at IS NULL;

      CREATE TRIGGER items_ai AFTER INSERT ON items BEGIN
        INSERT INTO items_fts(rowid, title, description)
        VALUES (new.rowid, new.title, new.description);
      END;

      CREATE TRIGGER items_ad AFTER DELETE ON items BEGIN
        INSERT INTO items_fts(items_fts, rowid, title, description)
        VALUES ('delete', old.rowid, old.title, old.description);
      END;

      CREATE TRIGGER items_au AFTER UPDATE OF title, description ON items
      WHEN old.title IS NOT new.title OR old.description IS NOT new.description BEGIN
        INSERT INTO items_fts(items_fts, rowid, title, description)
        VALUES ('delete', old.rowid, old.title, old.description);
        INSERT INTO items_fts(rowid, title, description)
        VALUES (new.rowid, new.title, new.description);
      END;

      INSERT INTO items_fts(items_fts) VALUES('rebuild');
    `,
  },
];

/**
 * Non-recoverable storage error thrown when SQLite rolls back an active outer transaction
 * mid-flight (for example, `SQLITE_FULL`, `SQLITE_IOERR`, `SQLITE_CORRUPT`, `ON CONFLICT ROLLBACK`,
 * or an explicit `ROLLBACK` inside a nested savepoint). Intentionally NOT a domain `B4WorkError`
 * so outer domain catch blocks cannot swallow it and continue executing in autocommit mode.
 */
export class SqliteTransactionAbortedError extends Error {
  readonly code = "SQLITE_TRANSACTION_ABORTED";

  constructor(
    message = "SQLite transaction was aborted and rolled back by SQLite.",
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "SqliteTransactionAbortedError";
  }
}

interface CommitFrame {
  callbacks: Array<() => void>;
  aborted: boolean;
  abortCause?: unknown;
}

export interface ScrubSqliteStorageOptions {
  /**
   * Run `VACUUM;` asynchronously on a single-flight deferred timer instead of blocking
   * the caller's call stack. `PRAGMA wal_checkpoint(TRUNCATE)` still runs synchronously
   * first (flushing `secure_delete`-zeroed pages and truncating the WAL immediately).
   * When omitted, runs `VACUUM;` inline for databases up to `inlineVacuumMaxBytes` (16 MiB)
   * and defers `VACUUM;` automatically for larger databases so HTTP requests never stall.
   */
  deferVacuum?: boolean;
  /** Database size threshold (in bytes) above which `VACUUM;` is deferred automatically. Defaults to 16 MiB. */
  inlineVacuumMaxBytes?: number;
  /**
   * Short `PRAGMA busy_timeout` cap (in ms) used during best-effort scrub statements so
   * a concurrent reader never stalls the event loop for the connection's full 5s timeout.
   */
  busyTimeoutMs?: number;
  /** Retry delays (in ms) when `VACUUM` fails or `wal_checkpoint(TRUNCATE)` returns `busy = 1`. */
  retryDelaysMs?: readonly number[];
  /** Delay (in ms) before running deferred `VACUUM`. Defaults to `25`. */
  deferDelayMs?: number;
}

export interface ScrubSqliteStorageResult {
  vacuumed: boolean;
  checkpointed: boolean;
  busy: boolean;
  retryScheduled: boolean;
}

const DEFAULT_INLINE_VACUUM_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_SCRUB_BUSY_TIMEOUT_MS = 50;
const DEFAULT_SCRUB_DEFER_DELAY_MS = 25;
const DEFAULT_SCRUB_RETRY_DELAYS_MS = [150, 500, 1500, 5000, 15_000] as const;

export class SqliteConnection {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  /** Verified pre-upgrade backup saved before migrating an existing database, if any. */
  preUpgradeBackupPath: string | null = null;
  private readonly allowMigrate: boolean;
  private readonly backupBeforeMigrate: boolean;
  private readonly clock: () => Date;
  private readonly commitFrames: CommitFrame[] = [];
  private readonly rawExec: DatabaseSync["exec"];
  private readonly rawPrepare: DatabaseSync["prepare"];
  private closed = false;
  private writeGeneration = 0;
  private scrubTimer: ReturnType<typeof setTimeout> | null = null;
  private scrubPendingVacuum = false;
  private scrubPendingCheckpoint = false;
  private scrubAttempt = 0;
  private scrubRetryDelaysMs: readonly number[] = DEFAULT_SCRUB_RETRY_DELAYS_MS;
  private scrubBusyTimeoutMs = DEFAULT_SCRUB_BUSY_TIMEOUT_MS;

  constructor(dbPath: string, options: SqliteConnectionOptions = {}) {
    this.dbPath = dbPath;
    this.allowMigrate = Boolean(options.allowMigrate);
    this.backupBeforeMigrate = options.backupBeforeMigrate ?? true;
    this.clock = options.clock ?? (() => new Date());
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    this.rawExec = this.db.exec.bind(this.db);
    this.rawPrepare = this.db.prepare.bind(this.db);
    this.installTransactionGuards();
    try {
      this.prepare();
    } catch (err) {
      this.db.close(); // Windows can't move or delete a file that is still open
      throw err;
    }
  }

  private installTransactionGuards(): void {
    const MUTATING_EXEC_RE =
      /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|VACUUM(?!\s+INTO\b)|REINDEX|ATTACH|DETACH)\b/i;

    this.db.exec = ((sql: string) => {
      this.assertTransactionHealthy();
      const res = this.rawExec(sql);
      if (MUTATING_EXEC_RE.test(sql)) {
        this.writeGeneration += 1;
      }
      return res;
    }) as DatabaseSync["exec"];

    this.db.prepare = ((sql: string) => {
      this.assertTransactionHealthy();
      const stmt = this.rawPrepare(sql);
      const isMutatingSql = MUTATING_EXEC_RE.test(sql);
      const origRun = stmt.run.bind(stmt);
      const origGet = stmt.get.bind(stmt);
      const origAll = stmt.all.bind(stmt);
      const origIterate = stmt.iterate.bind(stmt);
      stmt.run = ((...args: Parameters<typeof stmt.run>) => {
        this.assertTransactionHealthy();
        const res = origRun(...args);
        if (isMutatingSql || Number(res.changes) > 0) {
          this.writeGeneration += 1;
        }
        return res;
      }) as typeof stmt.run;
      stmt.get = ((...args: Parameters<typeof stmt.get>) => {
        this.assertTransactionHealthy();
        return origGet(...args);
      }) as typeof stmt.get;
      stmt.all = ((...args: Parameters<typeof stmt.all>) => {
        this.assertTransactionHealthy();
        return origAll(...args);
      }) as typeof stmt.all;
      stmt.iterate = ((...args: Parameters<typeof stmt.iterate>) => {
        this.assertTransactionHealthy();
        return origIterate(...args);
      }) as typeof stmt.iterate;
      return stmt;
    }) as DatabaseSync["prepare"];
  }

  /**
   * Monotonic fingerprint combining in-process writes and SQLite's cross-connection `data_version`
   * so unchanged databases can safely deduplicate rapid back-to-back backups.
   */
  getChangeFingerprint(): string {
    let dataVersion = 0;
    try {
      const row = this.rawPrepare("PRAGMA data_version;").get() as
        | { data_version?: number }
        | undefined;
      dataVersion = Number(row?.data_version ?? 0);
    } catch {
      // Ignore pragma errors on exotic handles
    }
    return `${this.writeGeneration}:${dataVersion}`;
  }

  private isInSqliteTransaction(): boolean {
    try {
      return this.db.isTransaction;
    } catch {
      return false;
    }
  }

  private isOuterTransactionAborted(): boolean {
    return this.commitFrames[0]?.aborted === true;
  }

  private markOuterTransactionAborted(
    cause?: unknown,
    message?: string,
  ): SqliteTransactionAbortedError {
    const outer = this.commitFrames[0];
    const existingCause = outer?.abortCause;
    const rootCause =
      cause instanceof SqliteTransactionAbortedError ? cause.cause : (cause ?? existingCause);
    if (outer) {
      outer.aborted = true;
      if (outer.abortCause === undefined && rootCause !== undefined) {
        outer.abortCause = rootCause;
      }
    }
    if (cause instanceof SqliteTransactionAbortedError && !message) {
      return cause;
    }
    return new SqliteTransactionAbortedError(
      message ?? "SQLite transaction was aborted and rolled back by SQLite.",
      rootCause,
    );
  }

  private assertTransactionHealthy(): void {
    if (this.commitFrames.length === 0) return;
    const outer = this.commitFrames[0];
    if (outer?.aborted || !this.isInSqliteTransaction()) {
      throw this.markOuterTransactionAborted(outer?.abortCause);
    }
  }

  private prepare(): void {
    // Set busy_timeout FIRST so concurrent cold-start processes wait cleanly instead of failing immediately
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    // SQLite's own lower() only knows the letters A to Z
    this.db.function("to_lower_case", { deterministic: true }, (text) =>
      String(text ?? "").toLowerCase(),
    );
    // Unicode case- and accent-folded search text matching ⌘K's `foldText`
    this.db.function("fold_search", { deterministic: true }, (text) =>
      foldText(String(text ?? "")),
    );
    // Exact wiki-link title normalization (trimmed, whitespace-collapsed, Unicode lowercased)
    this.db.function("normalize_wiki_target", { deterministic: true }, (text) =>
      normalizeWikiTarget(String(text ?? "")),
    );

    // Inspect schema state before touching journal mode or starting a write transaction so
    // refusing an older or newer database never mutates a single byte of the file.
    const state = this.inspectSchemaState();
    if (state.status === "newer") {
      throw new Error(formatNewerSchemaError(state.newer));
    }
    if (state.status === "older" && !this.allowMigrate) {
      throw new Error(OLDER_SCHEMA_ERROR_MESSAGE);
    }

    if (state.status === "older" && this.backupBeforeMigrate && this.dbPath !== ":memory:") {
      this.preUpgradeBackupPath = createPreUpgradeBackup(this.db, this.dbPath, this.clock());
    }

    this.db.exec("PRAGMA journal_mode = WAL;");
    if (state.status === "current") return;

    this.migrate();
  }

  private inspectSchemaState():
    | { status: "empty" }
    | { status: "current" }
    | { status: "older" }
    | { status: "newer"; newer: NewerSchemaMigration } {
    const tables = (
      this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);

    if (tables.length === 0) {
      return { status: "empty" };
    }
    if (!tables.includes("schema_migrations")) {
      return { status: "older" };
    }

    const appliedRows = this.db
      .prepare("SELECT namespace, id FROM schema_migrations")
      .all() as Array<{ namespace: string; id: number }>;

    const newer = findNewerSchemaMigration(appliedRows);
    if (newer) {
      return { status: "newer", newer };
    }

    const applied = new Set(appliedRows.map((row) => `${row.namespace}:${row.id}`));
    const hasPending = MIGRATIONS.some((m) => !applied.has(`${m.namespace}:${m.id}`));
    return hasPending ? { status: "older" } : { status: "current" };
  }

  private hasPendingForeignKeyDisableMigration(): boolean {
    const hasSchemaMigrations = Boolean(
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
        .get(),
    );
    if (!hasSchemaMigrations) {
      return MIGRATIONS.some((m) => m.disableForeignKeys);
    }
    const appliedRows = this.db
      .prepare("SELECT namespace, id FROM schema_migrations")
      .all() as Array<{ namespace: string; id: number }>;
    const applied = new Set(appliedRows.map((row) => `${row.namespace}:${row.id}`));
    return MIGRATIONS.some((m) => m.disableForeignKeys && !applied.has(`${m.namespace}:${m.id}`));
  }

  private migrate(): void {
    // SQLite ignores PRAGMA foreign_keys changes inside a transaction, so disable it outside
    // when any pending migration rebuilds a table, verify foreign_key_check inside the
    // transaction before committing, and always re-enable foreign_keys in finally.
    const disableFk = this.hasPendingForeignKeyDisableMigration();
    if (disableFk) {
      this.db.exec("PRAGMA foreign_keys = OFF;");
    }
    try {
      // Run migration check + application atomically under BEGIN IMMEDIATE so concurrent opens never race!
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS schema_migrations (
            namespace TEXT NOT NULL,
            id INTEGER NOT NULL,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL,
            PRIMARY KEY (namespace, id)
          );
        `);

        const appliedRows = this.db
          .prepare("SELECT namespace, id FROM schema_migrations")
          .all() as Array<{ namespace: string; id: number }>;

        const newer = findNewerSchemaMigration(appliedRows);
        if (newer) {
          throw new Error(formatNewerSchemaError(newer));
        }

        const applied = new Set(appliedRows.map((row) => `${row.namespace}:${row.id}`));
        const pending = MIGRATIONS.filter((m) => !applied.has(`${m.namespace}:${m.id}`));
        if (pending.length === 0) return;
        if (appliedRows.length > 0 && !this.allowMigrate) {
          throw new Error(OLDER_SCHEMA_ERROR_MESSAGE);
        }

        const nowIso = this.clock().toISOString();
        let ranFkRebuild = false;
        for (const migration of pending) {
          if (migration.sql) {
            this.db.exec(migration.sql);
          }
          if (migration.run) {
            migration.run(this.db, nowIso);
          }
          if (migration.disableForeignKeys) {
            ranFkRebuild = true;
          }
          this.db
            .prepare(
              "INSERT INTO schema_migrations (namespace, id, name, applied_at) VALUES (?, ?, ?, ?)",
            )
            .run(migration.namespace, migration.id, migration.name, nowIso);
        }

        if (ranFkRebuild) {
          const violations = this.db.prepare("PRAGMA foreign_key_check;").all();
          if (violations.length > 0) {
            throw new Error(
              `Database migration failed foreign_key_check with ${violations.length} violation(s).`,
            );
          }
        }
      });
    } finally {
      if (disableFk) {
        this.db.exec("PRAGMA foreign_keys = ON;");
      }
    }
  }

  /**
   * Registers a callback to execute strictly AFTER the outermost SQLite transaction commits.
   * Discarded automatically if the enclosing transaction or savepoint rolls back.
   */
  afterCommit(callback: () => void): void {
    const current = this.commitFrames[this.commitFrames.length - 1];
    if (current) {
      if (!this.isOuterTransactionAborted()) {
        current.callbacks.push(callback);
      }
      return;
    }
    safeInvoke(callback);
  }

  transaction<T>(fn: () => T): T {
    const depth = this.commitFrames.length;
    const isOuter = depth === 0;
    if (!isOuter) {
      this.assertTransactionHealthy();
    }
    const savepoint = `sp_${depth}`;
    // Begin transaction BEFORE pushing commit frame so a lock/busy error on BEGIN never corrupts frame depth!
    this.rawExec(isOuter ? "BEGIN IMMEDIATE;" : `SAVEPOINT ${savepoint};`);
    this.commitFrames.push({ callbacks: [], aborted: false });

    let popped = false;
    try {
      const result = fn();

      if (!this.isInSqliteTransaction() || this.isOuterTransactionAborted()) {
        throw this.markOuterTransactionAborted(
          undefined,
          isOuter
            ? "SQLite transaction was unexpectedly rolled back before COMMIT."
            : "Enclosing SQLite transaction was aborted inside nested savepoint.",
        );
      }

      this.rawExec(isOuter ? "COMMIT;" : `RELEASE SAVEPOINT ${savepoint};`);
      const frame = this.commitFrames.pop();
      popped = true;

      if (isOuter) {
        for (const cb of frame?.callbacks ?? []) {
          safeInvoke(cb);
        }
      } else {
        const parent = this.commitFrames[this.commitFrames.length - 1];
        if (parent && frame) {
          parent.callbacks.push(...frame.callbacks);
        }
      }

      return result;
    } catch (err) {
      if (!popped) {
        this.commitFrames.pop();
      }

      if (isOuter) {
        if (this.isInSqliteTransaction()) {
          try {
            this.rawExec("ROLLBACK;");
          } catch {
            // Connection may have already reset the transaction
          }
        }
        throw err;
      }

      // Nested savepoint (!isOuter): if SQLite auto-rolled back the enclosing transaction,
      // mark the outer frame aborted and throw a non-recoverable error instead of swallowing
      // "no such savepoint" and letting outer callers continue in autocommit mode.
      if (!this.isInSqliteTransaction() || this.isOuterTransactionAborted()) {
        throw this.markOuterTransactionAborted(err);
      }

      try {
        this.rawExec(`ROLLBACK TO SAVEPOINT ${savepoint};`);
        this.rawExec(`RELEASE SAVEPOINT ${savepoint};`);
      } catch (rollbackErr) {
        throw this.markOuterTransactionAborted(
          !this.isInSqliteTransaction() ? (err ?? rollbackErr) : rollbackErr,
        );
      }
      throw err;
    }
  }

  /**
   * Runs `fn` inside a SQLite transaction or savepoint and unconditionally rolls it back,
   * discarding all database mutations and `afterCommit` callbacks. Any error thrown by `fn`
   * propagates unchanged so callers can validate preconditions against the live execution path,
   * unless SQLite auto-rolled back an enclosing outer transaction (in which case a non-recoverable
   * `SqliteTransactionAbortedError` is thrown and the outer transaction is marked aborted).
   */
  dryRun<T>(fn: () => T): T {
    const depth = this.commitFrames.length;
    const isOuter = depth === 0;
    if (!isOuter) {
      this.assertTransactionHealthy();
    }
    const savepoint = `sp_dry_${depth}`;
    this.rawExec(isOuter ? "BEGIN IMMEDIATE;" : `SAVEPOINT ${savepoint};`);
    this.commitFrames.push({ callbacks: [], aborted: false });

    let fnError: unknown;
    let fnThrew = false;
    let result!: T;
    try {
      result = fn();
    } catch (err) {
      fnError = err;
      fnThrew = true;
    }

    this.commitFrames.pop();

    if (isOuter) {
      const stillInTx = this.isInSqliteTransaction();
      if (stillInTx) {
        try {
          this.rawExec("ROLLBACK;");
        } catch {
          // Connection may have already reset the transaction
        }
      }
      if (fnThrew) throw fnError;
      if (!stillInTx) {
        throw new SqliteTransactionAbortedError(
          "SQLite transaction was unexpectedly rolled back during dryRun.",
        );
      }
      return result;
    }

    if (!this.isInSqliteTransaction() || this.isOuterTransactionAborted()) {
      throw this.markOuterTransactionAborted(fnThrew ? fnError : undefined);
    }

    try {
      this.rawExec(`ROLLBACK TO SAVEPOINT ${savepoint};`);
      this.rawExec(`RELEASE SAVEPOINT ${savepoint};`);
    } catch (rollbackErr) {
      throw this.markOuterTransactionAborted(
        !this.isInSqliteTransaction() ? (fnThrew ? fnError : rollbackErr) : rollbackErr,
      );
    }

    if (fnThrew) throw fnError;
    return result;
  }

  hasPendingScrub(): boolean {
    return this.scrubTimer !== null || this.scrubPendingVacuum || this.scrubPendingCheckpoint;
  }

  private cancelScheduledScrub(): void {
    if (this.scrubTimer !== null) {
      clearTimeout(this.scrubTimer);
      this.scrubTimer = null;
    }
    this.scrubPendingVacuum = false;
    this.scrubPendingCheckpoint = false;
    this.scrubAttempt = 0;
  }

  private runVacuumAttempt(busyTimeoutMs: number): boolean {
    try {
      withTemporaryBusyTimeout(this.db, busyTimeoutMs, () => {
        this.db.exec("VACUUM;");
      });
      return true;
    } catch {
      return false;
    }
  }

  private runWalCheckpointAttempt(busyTimeoutMs: number): { ok: boolean; busy: boolean } {
    try {
      return withTemporaryBusyTimeout(this.db, busyTimeoutMs, () => {
        const row = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE);").get() as
          | { busy?: number; log?: number; checkpointed?: number }
          | undefined;
        if (!row || typeof row.busy !== "number") {
          return { ok: false, busy: true };
        }
        return { ok: row.busy === 0, busy: row.busy !== 0 };
      });
    } catch {
      return { ok: false, busy: true };
    }
  }

  private armScrubTimer(delayMs: number): boolean {
    if (this.closed) return false;
    if (this.scrubTimer !== null) {
      clearTimeout(this.scrubTimer);
      this.scrubTimer = null;
    }
    const clampedDelay = Math.max(0, Math.floor(delayMs));
    this.scrubTimer = setTimeout(() => {
      this.runDeferredScrub();
    }, clampedDelay);
    this.scrubTimer.unref();
    return true;
  }

  private runDeferredScrub(): void {
    this.scrubTimer = null;
    if (this.closed) {
      this.cancelScheduledScrub();
      return;
    }
    if (this.isInSqliteTransaction()) {
      this.scheduleNextRetry();
      return;
    }

    if (this.scrubPendingVacuum) {
      const vacuumed = this.runVacuumAttempt(this.scrubBusyTimeoutMs);
      if (vacuumed) {
        this.scrubPendingVacuum = false;
        // VACUUM writes fresh pages through WAL in WAL mode; always follow it with a truncate checkpoint.
        this.scrubPendingCheckpoint = true;
      }
    }

    if (this.scrubPendingCheckpoint) {
      const ck = this.runWalCheckpointAttempt(this.scrubBusyTimeoutMs);
      if (ck.ok) {
        this.scrubPendingCheckpoint = false;
      }
    }

    if (this.scrubPendingVacuum || this.scrubPendingCheckpoint) {
      this.scheduleNextRetry();
      return;
    }
    this.scrubAttempt = 0;
  }

  private scheduleNextRetry(): boolean {
    if (this.closed) return false;
    const delay = this.scrubRetryDelaysMs[this.scrubAttempt];
    if (delay === undefined) {
      this.scrubPendingVacuum = false;
      this.scrubPendingCheckpoint = false;
      this.scrubAttempt = 0;
      return false;
    }
    this.scrubAttempt += 1;
    return this.armScrubTimer(delay);
  }

  /**
   * Best-effort freelist & WAL compaction after a permanent purge or history redaction so deleted
   * bytes do not linger in SQLite free pages or the write-ahead log while preserving WAL mode.
   * Runs `VACUUM` and `PRAGMA wal_checkpoint(TRUNCATE)` in separate `try` blocks, inspects `{ busy }`
   * from `wal_checkpoint(TRUNCATE)`, and schedules a single-flight `unref()`'d deferred scrub/retry
   * (cleared automatically on `close()`) so HTTP callers never stall on `VACUUM` and blocked WAL
   * checkpoints are retried once readers release their snapshots.
   */
  scrubStorage(options: ScrubSqliteStorageOptions = {}): ScrubSqliteStorageResult {
    if (this.closed) {
      return { vacuumed: false, checkpointed: false, busy: false, retryScheduled: false };
    }
    if (this.dbPath === ":memory:") {
      let vacuumed = false;
      try {
        this.db.exec("VACUUM;");
        vacuumed = true;
      } catch {
        vacuumed = false;
      }
      return { vacuumed, checkpointed: true, busy: false, retryScheduled: false };
    }

    const inlineVacuumMaxBytes = options.inlineVacuumMaxBytes ?? DEFAULT_INLINE_VACUUM_MAX_BYTES;
    let shouldDeferVacuum = options.deferVacuum;
    if (shouldDeferVacuum === undefined) {
      try {
        shouldDeferVacuum = statSync(this.dbPath).size > inlineVacuumMaxBytes;
      } catch {
        shouldDeferVacuum = false;
      }
    }
    const deferVacuum = shouldDeferVacuum;
    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_SCRUB_BUSY_TIMEOUT_MS;
    const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_SCRUB_RETRY_DELAYS_MS;
    const deferDelayMs = options.deferDelayMs ?? DEFAULT_SCRUB_DEFER_DELAY_MS;
    this.scrubBusyTimeoutMs = busyTimeoutMs;
    this.scrubRetryDelaysMs = retryDelaysMs;

    if (this.isInSqliteTransaction()) {
      this.scrubPendingVacuum = true;
      this.scrubPendingCheckpoint = true;
      this.scrubAttempt = 0;
      const retryScheduled = this.armScrubTimer(retryDelaysMs[0] ?? deferDelayMs);
      return { vacuumed: false, checkpointed: false, busy: true, retryScheduled };
    }

    if (deferVacuum) {
      // Truncate the WAL synchronously now (flushing secure_delete-zeroed pages in ~1ms) and
      // run full VACUUM + trailing WAL truncation asynchronously on a single-flight timer.
      const ck = this.runWalCheckpointAttempt(busyTimeoutMs);
      this.scrubPendingVacuum = true;
      this.scrubPendingCheckpoint = true;
      this.scrubAttempt = 0;
      const initialDelay = ck.ok ? deferDelayMs : (retryDelaysMs[0] ?? deferDelayMs);
      const retryScheduled = this.armScrubTimer(initialDelay);
      return {
        vacuumed: false,
        checkpointed: ck.ok,
        busy: ck.busy,
        retryScheduled,
      };
    }

    // Synchronous mode: run VACUUM and WAL truncation in separate try blocks so a VACUUM error
    // (such as SQLITE_FULL or SQLITE_BUSY) never skips WAL truncation.
    const vacuumed = this.runVacuumAttempt(busyTimeoutMs);
    const ck = this.runWalCheckpointAttempt(busyTimeoutMs);
    if (!vacuumed || !ck.ok) {
      this.scrubPendingVacuum = this.scrubPendingVacuum || !vacuumed;
      this.scrubPendingCheckpoint = this.scrubPendingCheckpoint || !ck.ok;
      this.scrubAttempt = 0;
      const retryScheduled = this.scheduleNextRetry();
      return { vacuumed, checkpointed: ck.ok, busy: ck.busy, retryScheduled };
    }

    this.cancelScheduledScrub();
    return { vacuumed: true, checkpointed: true, busy: false, retryScheduled: false };
  }

  close(): void {
    this.closed = true;
    this.cancelScheduledScrub();
    this.db.close();
  }
}

function safeInvoke(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    console.error("[b4work-core] post-commit listener error:", err);
  }
}

function withTemporaryBusyTimeout<T>(db: DatabaseSync, tempMs: number, fn: () => T): T {
  const clamped = Math.max(0, Math.floor(tempMs));
  let prevTimeout: number | null = null;
  try {
    const row = db.prepare("PRAGMA busy_timeout;").get() as { timeout?: number } | undefined;
    if (typeof row?.timeout === "number" && Number.isFinite(row.timeout) && row.timeout >= 0) {
      prevTimeout = Math.floor(row.timeout);
    }
  } catch {
    // Ignore if reading pragma fails
  }
  const changed = prevTimeout === null || prevTimeout !== clamped;
  if (changed) {
    db.exec(`PRAGMA busy_timeout = ${clamped};`);
  }
  try {
    return fn();
  } finally {
    if (changed && prevTimeout !== null) {
      try {
        db.exec(`PRAGMA busy_timeout = ${prevTimeout};`);
      } catch {
        // Best-effort restore
      }
    }
  }
}

/**
 * Runs `fn` with SQLite `PRAGMA secure_delete = ON` so deleted/overwritten B-tree cells and freed
 * pages are zero-filled immediately, then restores the previous `secure_delete` mode in `finally`
 * so the zero-fill overhead never leaks for the remainder of the daemon process lifetime.
 */
export function withSecureDelete<T>(conn: SqliteConnection, fn: () => T): T {
  let prevValue: number | null = null;
  try {
    const row = conn.db.prepare("PRAGMA secure_delete;").get() as
      | { secure_delete?: number }
      | undefined;
    if (typeof row?.secure_delete === "number") {
      prevValue = row.secure_delete;
    }
  } catch {
    // Ignore if pragma read fails
  }
  const prevPragma = prevValue === 2 ? "FAST" : prevValue === 1 ? "ON" : "OFF";
  if (prevValue !== 1) {
    conn.db.exec("PRAGMA secure_delete = ON;");
  }
  try {
    return fn();
  } finally {
    if (prevValue !== 1) {
      try {
        conn.db.exec(`PRAGMA secure_delete = ${prevPragma};`);
      } catch {
        // Best-effort restore (connection may already be closed or aborted)
      }
    }
  }
}

/**
 * Best-effort freelist & WAL compaction after a permanent purge or history redaction so deleted
 * bytes do not linger in SQLite free pages or the write-ahead log while preserving WAL mode.
 */
export function scrubSqliteStorage(
  conn: SqliteConnection,
  options?: ScrubSqliteStorageOptions,
): ScrubSqliteStorageResult {
  return conn.scrubStorage(options);
}
