import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  type AddedFile,
  type CleanupUnusedFilesResult,
  type FileStorageSummary,
  type FileUsageRef,
  fileEnding,
  MAX_FILE_BYTES,
  readFileAddress,
  type StoredFileEntry,
  type StoredFileStatus,
  UNUSED_FILE_MIN_AGE_DAYS,
} from "@b4work/contracts";
import type { B4WorkCore } from "./b4work.ts";
import type { MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { isReversibleEvent, safeJsonParse } from "./mappers.ts";
import { describeFolderFsError, translateFolderFsError } from "./mirrorPaths.ts";
import type { AgentAccess } from "./modules.ts";
import {
  ensureSafeFilesDirAsync,
  readRegularFileBoundedAsync,
  STORED_FILE_NAME_RE,
  writeBufferChunkedAtomicAsync,
} from "./offsiteCommon.ts";

/*
 * Pictures and other files that are part of a text, in a folder beside the database. Each one is
 * named after its content. So a file never changes, adding it twice keeps it once, and whoever goes
 * back to an older text or backup finds the files that belong to it.
 */

const STORED_NAME_RE = STORED_FILE_NAME_RE;
const EMBEDDED_FILE_PREFIX_RE = /\/files\/([0-9a-f]{32})\//g;
const EMBEDDED_FILE_STOP_CHAR_RE = /[\s/\\?#"'<>[\]{}`*~|]/;
const TRAILING_FILE_DELIMITERS_RE = /[,.;:!?`*_~|]+$/;
const UNUSED_FILE_MIN_AGE_MS = UNUSED_FILE_MIN_AGE_DAYS * 24 * 60 * 60 * 1000;

/**
 * Scans embedded `/files/<32-hex>/<name>` addresses in arbitrary text/Markdown, supporting balanced
 * parentheses in filenames (e.g. `[Offer](/files/<id>/Offer(1).pdf)`) while stopping cleanly at
 * Markdown formatting delimiters and returning both stripped and unstripped candidate names.
 */
function scanEmbeddedFileAddresses(
  text: string,
): Array<{ id: string; rawName: string; stripped: string }> {
  const results: Array<{ id: string; rawName: string; stripped: string }> = [];
  for (const match of text.matchAll(EMBEDDED_FILE_PREFIX_RE)) {
    const id = match[1];
    if (!id || match.index === undefined) continue;
    const start = match.index + match[0].length;
    let end = start;
    let parenDepth = 0;
    while (end < text.length) {
      const ch = text[end];
      if (!ch || EMBEDDED_FILE_STOP_CHAR_RE.test(ch)) break;
      if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth -= 1;
      }
      end += 1;
    }
    const rawName = text.slice(start, end);
    if (!rawName) continue;
    const stripped = rawName.replace(TRAILING_FILE_DELIMITERS_RE, "");
    results.push({ id, rawName, stripped });
  }
  return results;
}

const FILE_REFERENCE_TABLES: ReadonlyArray<{ table: string; columns: readonly string[] }> = [
  { table: "items", columns: ["title", "description", "waiting_note", "fields_json", "meta_json"] },
  { table: "item_comments", columns: ["body"] },
  { table: "pages", columns: ["title", "content_md"] },
  { table: "page_revisions", columns: ["title", "content_md"] },
  { table: "spaces", columns: ["description", "settings_json"] },
  { table: "habits", columns: ["title", "description"] },
  { table: "habit_entries", columns: ["note"] },
  { table: "cycles", columns: ["name", "description"] },
  { table: "focus_sessions", columns: ["label", "note"] },
  { table: "proposals", columns: ["title", "payload_json", "result_json"] },
  { table: "event_log", columns: ["summary", "patch_before_json", "patch_after_json"] },
  { table: "app_state", columns: ["value_json"] },
];

/** Extracts stored `<32-hex><ending>` filenames referenced via `/files/<id>/<name>` in a text. */
export function extractStoredFileNames(
  text: string | null | undefined,
  target: Set<string> = new Set(),
): Set<string> {
  if (!text?.includes("/files/")) return target;
  for (const { id, rawName, stripped } of scanEmbeddedFileAddresses(text)) {
    for (const name of stripped && stripped !== rawName ? [rawName, stripped] : [rawName]) {
      const parsed = readFileAddress(`/files/${id}/${name}`);
      if (!parsed) continue;
      const stored = `${parsed.id}${fileEnding(parsed.name)}`;
      if (STORED_NAME_RE.test(stored)) target.add(stored);
    }
  }
  return target;
}

/** Finds which candidate stored filenames are still referenced anywhere in SQLite (active or trashed). */
export function findReferencedStoredFiles(
  db: DatabaseSync,
  candidates: ReadonlySet<string>,
): Set<string> {
  const referenced = new Set<string>();
  if (candidates.size === 0) return referenced;

  for (const { table, columns } of FILE_REFERENCE_TABLES) {
    const where = columns.map((col) => `${col} LIKE '%/files/%'`).join(" OR ");
    const rows = db
      .prepare(`SELECT ${columns.join(", ")} FROM ${table} WHERE ${where}`)
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      for (const col of columns) {
        const val = row[col];
        if (typeof val !== "string" || !val.includes("/files/")) continue;
        for (const stored of extractStoredFileNames(val)) {
          if (candidates.has(stored)) {
            referenced.add(stored);
            if (referenced.size === candidates.size) return referenced;
          }
        }
      }
    }
  }
  return referenced;
}

/** Safely deletes validated content-addressed files from `filesDir` (never symlinks or outside paths). */
export function deleteStoredFiles(filesDir: string | null, filenames: Iterable<string>): string[] {
  if (!filesDir) return [];
  const deleted: string[] = [];
  for (const name of new Set(filenames)) {
    if (!STORED_NAME_RE.test(name)) continue;
    const fullPath = join(filesDir, name);
    const lst = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
    try {
      rmSync(fullPath, { force: true });
      deleted.push(name);
    } catch {
      // Ignore cleanup race if already removed
    }
  }
  return deleted.sort();
}

/** Deletes only candidate files that have zero remaining references anywhere in SQLite. */
export function cleanupUnreferencedFiles(
  db: DatabaseSync,
  filesDir: string | null,
  candidates: ReadonlySet<string>,
): string[] {
  if (!filesDir || candidates.size === 0) return [];
  const stillReferenced = findReferencedStoredFiles(db, candidates);
  const unused = [...candidates].filter((name) => !stillReferenced.has(name));
  return deleteStoredFiles(filesDir, unused);
}

export function getFilesDir(dbPath: string): string | null {
  return dbPath === ":memory:" ? null : join(dirname(resolve(dbPath)), "files");
}

/** The part of an address that comes from the content of a file. */
export function idOf(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 32);
}

/** Keeps a file, and gives it the address that texts use for it. */
export function addFile(
  core: B4WorkCore,
  { name, content }: { name: string; content: Uint8Array },
): AddedFile {
  const givenName = readGivenName(name);
  if (content.byteLength === 0) throw new B4WorkError("VALIDATION", `“${givenName}” is empty.`);
  if (content.byteLength > MAX_FILE_BYTES) throw tooLarge(givenName);
  const dir = core.filesDir;
  if (!dir) throw new B4WorkError("VALIDATION", "Files need a folder, and this B4Work has none.");

  const id = idOf(content);
  const address = addressFor(id, givenName);
  const path = join(dir, id + fileEnding(address));
  // One that was cut short, such as by a full disk, is written again
  if (sizeOf(path) !== content.byteLength) {
    writeWhole(path, content);
  }
  const now = new Date(core.nowIso());
  try {
    utimesSync(path, now, now);
  } catch {
    // Non-fatal if the filesystem forbids updating timestamps
  }
  return { address, name: givenName, sizeBytes: content.byteLength };
}

export function addressFor(id: string, name: string): string {
  return `/files/${id}/${toAddressName(name)}`;
}

export function tooLarge(name: string): B4WorkError {
  const limit = `${MAX_FILE_BYTES / (1024 * 1024)} MB`;
  const message = `“${name}” is too large. Files can have up to ${limit}.`;
  return new B4WorkError("PAYLOAD_TOO_LARGE", message);
}

/**
 * Checks whether an agent with `access` is allowed to read the file at `address` (#62, #123).
 * - Grants access immediately when a human/system-authored (or human-approved) active record in an
 *   accessible scope references the exact stored filename (Spaces, cycles, focus sessions, habits,
 *   human/system comments, human-approved executed proposals, and human/system-authored references
 *   in items, pages, or habit entries).
 * - Prevents agents from self-authorizing closed-Space, Trash, or historical files by pasting a
 *   `/files/<id>/...` URL into an unapproved proposal, an agent comment, or an open-Space item,
 *   page, or habit entry: pending/rejected/failed/standing-order proposals never grant access, and
 *   agent-authored comment/item/page/habit-entry references only authorize files that have zero
 *   closed-Space, Trash, older-revision, app-state, or non-agent-history references.
 * - Under partial access (closed Spaces or `per_space` mode), fails closed (`false`) without
 *   revealing closed Space names.
 * - Under full access, refuses files referenced ONLY in Trash, older page revisions, raw event
 *   history, proposals, or app state (`findReferencedStoredFiles`), while keeping freshly uploaded
 *   unreferenced files readable.
 */
export function isFileReadableByAgent(
  core: B4WorkCore,
  address: string,
  access: AgentAccess,
): boolean {
  if (!access.allowsGlobal && access.allowedSpaceIds.size === 0) return false;
  const parsed = readFileAddress(address);
  if (!parsed) return false;
  const stored = `${parsed.id}${fileEnding(parsed.name)}`;
  if (!STORED_NAME_RE.test(stored)) return false;
  const pattern = `%/files/${parsed.id}/%`;
  const db = core.conn.db;
  const globalMods = core.listEffectiveModules();
  const pagesGlobalMode =
    globalMods.find((m) => m.manifest.id === "pages")?.globalMode ?? "disabled";
  const habitsGlobalMode =
    globalMods.find((m) => m.manifest.id === "habits")?.globalMode ?? "disabled";
  const todayEnabled = core.isModuleEnabled("today");

  const isPagesEnabledForScope = (spaceId: string | null): boolean =>
    spaceId !== null ? core.isModuleEnabled("pages", spaceId) : pagesGlobalMode === "enabled";
  const isHabitsEnabledForScope = (spaceId: string | null): boolean =>
    spaceId !== null ? core.isModuleEnabled("habits", spaceId) : habitsGlobalMode === "enabled";

  const rowMatchesStored = (texts: ReadonlyArray<unknown>): boolean =>
    texts.some((val) => typeof val === "string" && extractStoredFileNames(val).has(stored));

  const humanApprovedBatchCache = new Map<string, boolean>();
  const isHumanApprovedBatch = (batchId: string | null): boolean => {
    if (!batchId) return false;
    const cached = humanApprovedBatchCache.get(batchId);
    if (cached !== undefined) return cached;
    const found = Boolean(
      db
        .prepare(
          `SELECT 1 FROM event_log
           WHERE batch_id = ? AND action = 'proposal.executed' AND actor_type = 'user'
           LIMIT 1`,
        )
        .get(batchId),
    );
    humanApprovedBatchCache.set(batchId, found);
    return found;
  };

  const isEntityRefNonAgentAuthored = (
    entityTypes: readonly string[],
    entityId: string,
    fallbackNonAgent: () => boolean,
  ): boolean => {
    const placeholders = entityTypes.map(() => "?").join(", ");
    const events = db
      .prepare(
        `SELECT actor_type, batch_id, patch_after_json
         FROM event_log
         WHERE entity_type IN (${placeholders}) AND entity_id = ? AND patch_after_json LIKE ?
         ORDER BY seq DESC`,
      )
      .all(...entityTypes, entityId, pattern) as Array<{
      actor_type: string;
      batch_id: string | null;
      patch_after_json: string | null;
    }>;
    let sawMatchingEvent = false;
    for (const ev of events) {
      if (!rowMatchesStored([ev.patch_after_json])) continue;
      sawMatchingEvent = true;
      if (ev.actor_type !== "agent" || isHumanApprovedBatch(ev.batch_id)) {
        return true;
      }
    }
    return sawMatchingEvent ? false : fallbackNonAgent();
  };

  const evaluateActiveReferences = (): {
    hasTrustedReference: boolean;
    hasAgentAccessibleReference: boolean;
  } => {
    let hasAgentAccessibleReference = false;

    const itemRows = db
      .prepare(
        `SELECT i.id, i.space_id, i.source, i.title, i.description, i.waiting_note, i.fields_json, i.meta_json
         FROM items i
         LEFT JOIN spaces sp ON sp.id = i.space_id
         WHERE i.deleted_at IS NULL
           AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
           AND (i.title LIKE ? OR i.description LIKE ? OR i.waiting_note LIKE ?
                OR i.fields_json LIKE ? OR i.meta_json LIKE ?)`,
      )
      .all(pattern, pattern, pattern, pattern, pattern) as Array<{
      id: string;
      space_id: string | null;
      source: string;
      title: string;
      description: string;
      waiting_note: string | null;
      fields_json: string;
      meta_json: string;
    }>;
    for (const row of itemRows) {
      if (!access.canAccessSpace(row.space_id)) continue;
      if (
        !rowMatchesStored([
          row.title,
          row.description,
          row.waiting_note,
          row.fields_json,
          row.meta_json,
        ])
      ) {
        continue;
      }
      if (isEntityRefNonAgentAuthored(["item"], row.id, () => row.source !== "agent")) {
        return { hasTrustedReference: true, hasAgentAccessibleReference: true };
      }
      hasAgentAccessibleReference = true;
    }

    // Human/system-authored comments authorize file reads directly; agent-authored comments only
    // authorize files that have zero closed-Space, Trash, older-revision, or non-agent-history
    // references (so agents can read files they uploaded and shared in comments without being able
    // to self-grant access to restricted files).
    const commentRows = db
      .prepare(
        `SELECT i.space_id, c.actor_type, c.body FROM item_comments c
         JOIN items i ON i.id = c.item_id
         LEFT JOIN spaces sp ON sp.id = i.space_id
         WHERE c.deleted_at IS NULL AND i.deleted_at IS NULL
           AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
           AND c.body LIKE ?`,
      )
      .all(pattern) as Array<{ space_id: string | null; actor_type: string; body: string }>;
    for (const row of commentRows) {
      if (!access.canAccessSpace(row.space_id) || !rowMatchesStored([row.body])) continue;
      if (row.actor_type !== "agent") {
        return { hasTrustedReference: true, hasAgentAccessibleReference: true };
      }
      hasAgentAccessibleReference = true;
    }

    const pageRows = db
      .prepare(
        `SELECT p.id, p.space_id, p.version, p.title, p.content_md FROM pages p
         LEFT JOIN spaces sp ON sp.id = p.space_id
         WHERE p.deleted_at IS NULL
           AND (p.space_id IS NULL OR sp.deleted_at IS NULL)
           AND (p.title LIKE ? OR p.content_md LIKE ?)`,
      )
      .all(pattern, pattern) as Array<{
      id: string;
      space_id: string | null;
      version: number;
      title: string;
      content_md: string;
    }>;
    for (const row of pageRows) {
      if (!access.canAccessSpace(row.space_id) || !isPagesEnabledForScope(row.space_id)) {
        continue;
      }
      if (!rowMatchesStored([row.title, row.content_md])) continue;
      const fallbackPageNonAgent = () => {
        const rev = db
          .prepare(
            `SELECT actor_type, title, content_md FROM page_revisions
             WHERE page_id = ? AND actor_type != 'agent' AND (title LIKE ? OR content_md LIKE ?)
             LIMIT 1`,
          )
          .get(row.id, pattern, pattern) as
          | { actor_type: string; title: string; content_md: string }
          | undefined;
        return Boolean(rev && rowMatchesStored([rev.title, rev.content_md]));
      };
      if (isEntityRefNonAgentAuthored(["page"], row.id, fallbackPageNonAgent)) {
        return { hasTrustedReference: true, hasAgentAccessibleReference: true };
      }
      hasAgentAccessibleReference = true;
    }

    const spaceRows = db
      .prepare(
        `SELECT id, description, settings_json FROM spaces
         WHERE deleted_at IS NULL AND (description LIKE ? OR settings_json LIKE ?)`,
      )
      .all(pattern, pattern) as Array<{ id: string; description: string; settings_json: string }>;
    if (
      spaceRows.some(
        (row) =>
          access.canAccessSpace(row.id) && rowMatchesStored([row.description, row.settings_json]),
      )
    ) {
      return { hasTrustedReference: true, hasAgentAccessibleReference: true };
    }

    const habitRows = db
      .prepare(
        `SELECT h.space_id, h.title, h.description FROM habits h
         LEFT JOIN spaces sp ON sp.id = h.space_id
         WHERE h.deleted_at IS NULL
           AND (h.space_id IS NULL OR sp.deleted_at IS NULL)
           AND (h.title LIKE ? OR h.description LIKE ?)`,
      )
      .all(pattern, pattern) as Array<{
      space_id: string | null;
      title: string;
      description: string;
    }>;
    if (
      habitRows.some(
        (row) =>
          access.canAccessSpace(row.space_id) &&
          isHabitsEnabledForScope(row.space_id) &&
          rowMatchesStored([row.title, row.description]),
      )
    ) {
      return { hasTrustedReference: true, hasAgentAccessibleReference: true };
    }

    const habitEntryRows = db
      .prepare(
        `SELECT h.id AS habit_id, h.space_id, e.note FROM habit_entries e
         JOIN habits h ON h.id = e.habit_id
         LEFT JOIN spaces sp ON sp.id = h.space_id
         WHERE h.deleted_at IS NULL
           AND (h.space_id IS NULL OR sp.deleted_at IS NULL)
           AND e.note LIKE ?`,
      )
      .all(pattern) as Array<{ habit_id: string; space_id: string | null; note: string }>;
    for (const row of habitEntryRows) {
      if (!access.canAccessSpace(row.space_id) || !isHabitsEnabledForScope(row.space_id)) {
        continue;
      }
      if (!rowMatchesStored([row.note])) continue;
      if (isEntityRefNonAgentAuthored(["habit", "habit_entries"], row.habit_id, () => true)) {
        return { hasTrustedReference: true, hasAgentAccessibleReference: true };
      }
      hasAgentAccessibleReference = true;
    }

    const cycleRows = db
      .prepare(
        `SELECT c.space_id, c.name, c.description FROM cycles c
         JOIN spaces sp ON sp.id = c.space_id
         WHERE c.deleted_at IS NULL AND sp.deleted_at IS NULL
           AND (c.name LIKE ? OR c.description LIKE ?)`,
      )
      .all(pattern, pattern) as Array<{ space_id: string; name: string; description: string }>;
    if (
      cycleRows.some(
        (row) =>
          access.canAccessSpace(row.space_id) &&
          core.isModuleEnabled("cycles", row.space_id) &&
          rowMatchesStored([row.name, row.description]),
      )
    ) {
      return { hasTrustedReference: true, hasAgentAccessibleReference: true };
    }

    if (todayEnabled) {
      const focusRows = db
        .prepare(
          `SELECT COALESCE(i.space_id, f.space_id) AS space_id, f.label, f.note
           FROM focus_sessions f
           LEFT JOIN items i ON i.id = f.item_id AND i.deleted_at IS NULL
           LEFT JOIN spaces sp ON sp.id = COALESCE(i.space_id, f.space_id)
           WHERE f.deleted_at IS NULL
             AND (COALESCE(i.space_id, f.space_id) IS NULL OR sp.deleted_at IS NULL)
             AND (f.label LIKE ? OR f.note LIKE ?)`,
        )
        .all(pattern, pattern) as Array<{ space_id: string | null; label: string; note: string }>;
      if (
        focusRows.some(
          (row) => access.canAccessSpace(row.space_id) && rowMatchesStored([row.label, row.note]),
        )
      ) {
        return { hasTrustedReference: true, hasAgentAccessibleReference: true };
      }
    }

    // Only human-approved executed proposals can authorize file reads — NEVER pending, rejected,
    // failed, expired, or standing-order auto-approved proposals.
    const proposalRows = db
      .prepare(
        `SELECT p.space_id, p.command_id, p.title, p.payload_json, p.result_json, p.based_on_item_id
         FROM proposals p
         LEFT JOIN spaces sp ON sp.id = p.space_id
         WHERE p.status = 'executed'
           AND (p.resolved_by IS NULL OR p.resolved_by NOT LIKE 'standing_order:%')
           AND (p.space_id IS NULL OR sp.deleted_at IS NULL)
           AND (p.title LIKE ? OR p.payload_json LIKE ? OR p.result_json LIKE ?)`,
      )
      .all(pattern, pattern, pattern) as Array<{
      space_id: string | null;
      command_id: string;
      title: string;
      payload_json: string;
      result_json: string | null;
      based_on_item_id: string | null;
    }>;
    for (const row of proposalRows) {
      if (!rowMatchesStored([row.title, row.payload_json, row.result_json])) continue;
      const decoded = safeJsonParse<unknown>(row.payload_json, {});
      const payloadObj =
        decoded && typeof decoded === "object" && !Array.isArray(decoded)
          ? (decoded as Record<string, unknown>)
          : {};
      const spaceIds = core.resolveProposalSpaceIds({
        spaceId: row.space_id,
        commandId: row.command_id,
        payload: payloadObj,
        basedOnItemId: row.based_on_item_id,
      });
      if (spaceIds.length > 0 && spaceIds.every((sid) => access.canAccessSpace(sid))) {
        return { hasTrustedReference: true, hasAgentAccessibleReference: true };
      }
    }

    return { hasTrustedReference: false, hasAgentAccessibleReference };
  };

  /**
   * Returns true if `stored` appears in any closed Space, disabled module, Trash record, older or
   * non-agent page revision, inaccessible proposal, app state, or non-agent history entry.
   */
  const hasRestrictedOrNonAgentReference = (): boolean => {
    const itemRows = db
      .prepare(
        `SELECT i.space_id, i.deleted_at, sp.deleted_at AS space_deleted_at,
                i.title, i.description, i.waiting_note, i.fields_json, i.meta_json
         FROM items i
         LEFT JOIN spaces sp ON sp.id = i.space_id
         WHERE i.title LIKE ? OR i.description LIKE ? OR i.waiting_note LIKE ?
            OR i.fields_json LIKE ? OR i.meta_json LIKE ?`,
      )
      .all(pattern, pattern, pattern, pattern, pattern) as Array<{
      space_id: string | null;
      deleted_at: string | null;
      space_deleted_at: string | null;
      title: string;
      description: string;
      waiting_note: string | null;
      fields_json: string;
      meta_json: string;
    }>;
    for (const row of itemRows) {
      if (
        !rowMatchesStored([
          row.title,
          row.description,
          row.waiting_note,
          row.fields_json,
          row.meta_json,
        ])
      ) {
        continue;
      }
      if (
        row.deleted_at !== null ||
        row.space_deleted_at !== null ||
        !access.canAccessSpace(row.space_id)
      ) {
        return true;
      }
    }

    const commentRows = db
      .prepare(
        `SELECT c.deleted_at, i.space_id, i.deleted_at AS item_deleted_at,
                sp.deleted_at AS space_deleted_at, c.body
         FROM item_comments c
         LEFT JOIN items i ON i.id = c.item_id
         LEFT JOIN spaces sp ON sp.id = i.space_id
         WHERE c.body LIKE ?`,
      )
      .all(pattern) as Array<{
      deleted_at: string | null;
      space_id: string | null;
      item_deleted_at: string | null;
      space_deleted_at: string | null;
      body: string;
    }>;
    for (const row of commentRows) {
      if (!rowMatchesStored([row.body])) continue;
      if (
        row.deleted_at !== null ||
        row.item_deleted_at !== null ||
        row.space_deleted_at !== null ||
        !access.canAccessSpace(row.space_id) ||
        !todayEnabled
      ) {
        return true;
      }
    }

    const pageRows = db
      .prepare(
        `SELECT p.space_id, p.deleted_at, sp.deleted_at AS space_deleted_at, p.title, p.content_md
         FROM pages p
         LEFT JOIN spaces sp ON sp.id = p.space_id
         WHERE p.title LIKE ? OR p.content_md LIKE ?`,
      )
      .all(pattern, pattern) as Array<{
      space_id: string | null;
      deleted_at: string | null;
      space_deleted_at: string | null;
      title: string;
      content_md: string;
    }>;
    for (const row of pageRows) {
      if (!rowMatchesStored([row.title, row.content_md])) continue;
      if (
        row.deleted_at !== null ||
        row.space_deleted_at !== null ||
        !access.canAccessSpace(row.space_id) ||
        !isPagesEnabledForScope(row.space_id)
      ) {
        return true;
      }
    }

    const revRows = db
      .prepare(
        `SELECT r.version, r.actor_type, r.title, r.content_md,
                p.id AS page_id, p.space_id, p.version AS page_version, p.deleted_at AS page_deleted_at,
                p.title AS page_title, p.content_md AS page_content_md,
                sp.deleted_at AS space_deleted_at
         FROM page_revisions r
         LEFT JOIN pages p ON p.id = r.page_id
         LEFT JOIN spaces sp ON sp.id = p.space_id
         WHERE r.title LIKE ? OR r.content_md LIKE ?`,
      )
      .all(pattern, pattern) as Array<{
      version: number;
      actor_type: string;
      title: string;
      content_md: string;
      page_id: string | null;
      space_id: string | null;
      page_version: number | null;
      page_deleted_at: string | null;
      page_title: string | null;
      page_content_md: string | null;
      space_deleted_at: string | null;
    }>;
    for (const row of revRows) {
      if (!rowMatchesStored([row.title, row.content_md])) continue;
      if (
        !row.page_id ||
        row.page_deleted_at !== null ||
        row.space_deleted_at !== null ||
        !access.canAccessSpace(row.space_id) ||
        !isPagesEnabledForScope(row.space_id) ||
        row.actor_type !== "agent" ||
        (row.page_version !== null &&
          row.version < row.page_version &&
          !rowMatchesStored([row.page_title, row.page_content_md]))
      ) {
        return true;
      }
    }

    const spaceRows = db
      .prepare(
        `SELECT id, deleted_at, description, settings_json FROM spaces
         WHERE description LIKE ? OR settings_json LIKE ?`,
      )
      .all(pattern, pattern) as Array<{
      id: string;
      deleted_at: string | null;
      description: string;
      settings_json: string;
    }>;
    for (const row of spaceRows) {
      if (!rowMatchesStored([row.description, row.settings_json])) continue;
      if (row.deleted_at !== null || !access.canAccessSpace(row.id)) return true;
    }

    const habitRows = db
      .prepare(
        `SELECT h.space_id, h.deleted_at, sp.deleted_at AS space_deleted_at, h.title, h.description
         FROM habits h
         LEFT JOIN spaces sp ON sp.id = h.space_id
         WHERE h.title LIKE ? OR h.description LIKE ?`,
      )
      .all(pattern, pattern) as Array<{
      space_id: string | null;
      deleted_at: string | null;
      space_deleted_at: string | null;
      title: string;
      description: string;
    }>;
    for (const row of habitRows) {
      if (!rowMatchesStored([row.title, row.description])) continue;
      if (
        row.deleted_at !== null ||
        row.space_deleted_at !== null ||
        !access.canAccessSpace(row.space_id) ||
        !isHabitsEnabledForScope(row.space_id)
      ) {
        return true;
      }
    }

    const habitEntryRows = db
      .prepare(
        `SELECT h.space_id, h.deleted_at, sp.deleted_at AS space_deleted_at, e.note
         FROM habit_entries e
         LEFT JOIN habits h ON h.id = e.habit_id
         LEFT JOIN spaces sp ON sp.id = h.space_id
         WHERE e.note LIKE ?`,
      )
      .all(pattern) as Array<{
      space_id: string | null;
      deleted_at: string | null;
      space_deleted_at: string | null;
      note: string;
    }>;
    for (const row of habitEntryRows) {
      if (!rowMatchesStored([row.note])) continue;
      if (
        row.deleted_at !== null ||
        row.space_deleted_at !== null ||
        !access.canAccessSpace(row.space_id) ||
        !isHabitsEnabledForScope(row.space_id)
      ) {
        return true;
      }
    }

    const cycleRows = db
      .prepare(
        `SELECT c.space_id, c.deleted_at, sp.deleted_at AS space_deleted_at, c.name, c.description
         FROM cycles c
         LEFT JOIN spaces sp ON sp.id = c.space_id
         WHERE c.name LIKE ? OR c.description LIKE ?`,
      )
      .all(pattern, pattern) as Array<{
      space_id: string;
      deleted_at: string | null;
      space_deleted_at: string | null;
      name: string;
      description: string;
    }>;
    for (const row of cycleRows) {
      if (!rowMatchesStored([row.name, row.description])) continue;
      if (
        row.deleted_at !== null ||
        row.space_deleted_at !== null ||
        !access.canAccessSpace(row.space_id) ||
        !core.isModuleEnabled("cycles", row.space_id)
      ) {
        return true;
      }
    }

    const focusRows = db
      .prepare(
        `SELECT COALESCE(i.space_id, f.space_id) AS space_id,
                f.deleted_at, i.deleted_at AS item_deleted_at, sp.deleted_at AS space_deleted_at,
                f.label, f.note
         FROM focus_sessions f
         LEFT JOIN items i ON i.id = f.item_id
         LEFT JOIN spaces sp ON sp.id = COALESCE(i.space_id, f.space_id)
         WHERE f.label LIKE ? OR f.note LIKE ?`,
      )
      .all(pattern, pattern) as Array<{
      space_id: string | null;
      deleted_at: string | null;
      item_deleted_at: string | null;
      space_deleted_at: string | null;
      label: string;
      note: string;
    }>;
    for (const row of focusRows) {
      if (!rowMatchesStored([row.label, row.note])) continue;
      if (
        row.deleted_at !== null ||
        row.item_deleted_at !== null ||
        row.space_deleted_at !== null ||
        !access.canAccessSpace(row.space_id) ||
        !todayEnabled
      ) {
        return true;
      }
    }

    const proposalRows = db
      .prepare(
        `SELECT p.space_id, p.command_id, p.title, p.payload_json, p.result_json, p.based_on_item_id,
                sp.deleted_at AS space_deleted_at
         FROM proposals p
         LEFT JOIN spaces sp ON sp.id = p.space_id
         WHERE p.title LIKE ? OR p.payload_json LIKE ? OR p.result_json LIKE ?`,
      )
      .all(pattern, pattern, pattern) as Array<{
      space_id: string | null;
      command_id: string;
      title: string;
      payload_json: string;
      result_json: string | null;
      based_on_item_id: string | null;
      space_deleted_at: string | null;
    }>;
    for (const row of proposalRows) {
      if (!rowMatchesStored([row.title, row.payload_json, row.result_json])) continue;
      if (row.space_deleted_at !== null) return true;
      const decoded = safeJsonParse<unknown>(row.payload_json, {});
      const payloadObj =
        decoded && typeof decoded === "object" && !Array.isArray(decoded)
          ? (decoded as Record<string, unknown>)
          : {};
      const spaceIds = core.resolveProposalSpaceIds({
        spaceId: row.space_id,
        commandId: row.command_id,
        payload: payloadObj,
        basedOnItemId: row.based_on_item_id,
      });
      if (spaceIds.length === 0 || spaceIds.some((sid) => !access.canAccessSpace(sid))) {
        return true;
      }
    }

    const appStateRows = db
      .prepare("SELECT value_json FROM app_state WHERE value_json LIKE ?")
      .all(pattern) as Array<{ value_json: string }>;
    if (appStateRows.some((row) => rowMatchesStored([row.value_json]))) {
      return true;
    }

    const nonAgentEventRows = db
      .prepare(
        `SELECT summary, patch_before_json, patch_after_json
         FROM event_log
         WHERE actor_type != 'agent'
           AND (summary LIKE ? OR patch_before_json LIKE ? OR patch_after_json LIKE ?)`,
      )
      .all(pattern, pattern, pattern) as Array<{
      summary: string;
      patch_before_json: string | null;
      patch_after_json: string | null;
    }>;
    if (
      nonAgentEventRows.some((row) =>
        rowMatchesStored([row.summary, row.patch_before_json, row.patch_after_json]),
      )
    ) {
      return true;
    }

    return false;
  };

  const { hasTrustedReference, hasAgentAccessibleReference } = evaluateActiveReferences();
  if (hasTrustedReference) return true;
  if (hasAgentAccessibleReference && !hasRestrictedOrNonAgentReference()) return true;

  // Under partial access (closed Spaces or per_space), require an authorized active reference.
  if (!access.allowsGlobal || access.closedSpaceCount > 0) {
    return false;
  }

  // Under full access, refuse files referenced ONLY in Trash, older page revisions, raw event
  // history, proposals, or internal app state, while letting freshly uploaded unreferenced files
  // stay readable.
  return !findReferencedStoredFiles(db, new Set([stored])).has(stored);
}

/** Where a file is on this computer, or null when it isn't here. */
export function findFile(filesDir: string | null, address: string): string | null {
  const file = readFileAddress(address);
  if (!filesDir || !file) return null;
  const path = join(filesDir, file.id + fileEnding(file.name));
  return sizeOf(path) === null ? null : path;
}

/** The names of all files in a folder. */
export function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => STORED_NAME_RE.test(name));
}

/** The names and sizes of all valid regular files (within `MAX_FILE_BYTES`) in a local folder. */
export function listFilesWithSizes(
  dir: string,
  options: { maxBytes?: number } = {},
): Array<{ filename: string; sizeBytes: number }> {
  const dirLst = lstatSync(dir, { throwIfNoEntry: false });
  if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) return [];
  const maxBytes = options.maxBytes ?? MAX_FILE_BYTES;
  const files: Array<{ filename: string; sizeBytes: number }> = [];
  for (const name of readdirSync(dir)) {
    if (!STORED_NAME_RE.test(name)) continue;
    const lst = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (lst && !lst.isSymbolicLink() && lst.isFile() && lst.size <= maxBytes) {
      files.push({ filename: name, sizeBytes: lst.size });
    }
  }
  return files;
}

/** Async variant for off-site / cloud-backed folders so listing never blocks the event loop. */
export async function listFilesAsync(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir);
    return entries.filter((name) => STORED_NAME_RE.test(name));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

export interface CopyFilesProgress {
  copiedFiles: number;
  skippedFiles: number;
  totalFiles: number;
  failedFiles: number;
  currentFile: string | null;
}

export interface CopyNewFilesOptions {
  /** Called whenever a file is verified/skipped/copied or a chunk of bytes is written. */
  onProgress?: (progress: CopyFilesProgress) => void;
  /** Optional AbortSignal to stop between files or chunks. */
  signal?: AbortSignal;
  /** Chunk size in bytes for progress-reporting atomic writes (default 1 MiB). */
  chunkBytes?: number;
  /** Upper bound per attachment in bytes (defaults to `MAX_FILE_BYTES`). */
  maxFileBytes?: number;
}

export interface CopiedFiles {
  copied: number;
  failed: Array<{ filename: string; error: string }>;
}

/**
 * Copies the files that another folder doesn't have yet.
 * Checks each known filename with `lstat` instead of listing `to` with `readdir`, so cloud drives
 * where directory listing stalls still work reliably and truncated copies are replaced atomically.
 * Refuses symlinked or non-directory `from`/`to` folders and enforces `MAX_FILE_BYTES` via
 * `O_NOFOLLOW` + `fstat` and bounded reads.
 */
export async function copyNewFiles(
  from: string,
  to: string,
  options: CopyNewFilesOptions = {},
): Promise<CopiedFiles> {
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  await ensureSafeFilesDirAsync(to, { create: false });

  try {
    const fromLst = await lstat(from);
    if (fromLst.isSymbolicLink()) {
      throw new B4WorkError("VALIDATION", "Refusing to use symbolic link for files folder");
    }
    if (!fromLst.isDirectory()) {
      throw new B4WorkError("VALIDATION", "Refusing to use non-directory for files folder");
    }
  } catch (err) {
    if (err instanceof B4WorkError) throw err;
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { copied: 0, failed: [] };
    throw err;
  }

  const candidateNames = (await readdir(from)).filter((name) => STORED_NAME_RE.test(name));
  const localFiles: Array<{ filename: string; sizeBytes: number }> = [];
  for (const name of candidateNames) {
    try {
      const lst = await lstat(join(from, name));
      if (!lst.isSymbolicLink() && lst.isFile()) {
        localFiles.push({ filename: name, sizeBytes: lst.size });
      }
    } catch {
      // Skip vanished entries cleanly
    }
  }
  if (localFiles.length === 0) return { copied: 0, failed: [] };

  const failed: CopiedFiles["failed"] = [];
  let copied = 0;
  let skipped = 0;
  let ensuredDir = false;

  const emitProgress = (currentFile: string | null) => {
    options.onProgress?.({
      copiedFiles: copied + skipped,
      skippedFiles: skipped,
      totalFiles: localFiles.length,
      failedFiles: failed.length,
      currentFile,
    });
  };

  for (const { filename: name, sizeBytes } of localFiles) {
    if (options.signal?.aborted) break;
    const dstPath = join(to, name);
    try {
      if (sizeBytes > maxFileBytes) {
        failed.push({ filename: name, error: "File exceeds maximum allowed size" });
        emitProgress(name);
        continue;
      }

      let alreadyThere = false;
      try {
        const dstLst = await lstat(dstPath);
        if (dstLst.isSymbolicLink() || !dstLst.isFile()) {
          failed.push({
            filename: name,
            error: "Refusing to overwrite symlink or non-file in destination folder",
          });
          emitProgress(name);
          continue;
        }
        if (dstLst.size === sizeBytes) {
          alreadyThere = true;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          throw translateFolderFsError(err, to, "read");
        }
      }

      if (alreadyThere) {
        skipped += 1;
        emitProgress(name);
        continue;
      }

      const content = await readRegularFileBoundedAsync(join(from, name), maxFileBytes);
      if (!name.startsWith(idOf(content))) throw new Error("The file is damaged");
      if (!ensuredDir) {
        await ensureSafeFilesDirAsync(to, { create: true, mode: 0o700 });
        ensuredDir = true;
      }
      await writeBufferChunkedAtomicAsync(dstPath, content, {
        chunkBytes: options.chunkBytes,
        signal: options.signal,
        onChunk: () => emitProgress(name),
      });
      copied += 1;
      emitProgress(name);
    } catch (err) {
      const fsMessage = describeFolderFsError(err, to, "write");
      failed.push({
        filename: name,
        error: fsMessage ?? (err instanceof Error ? err.message : String(err)),
      });
      emitProgress(name);
    }
  }
  return { copied, failed };
}

/** The name without folders and without characters that nobody can see. */
function readGivenName(name: string): string {
  const last = name.normalize("NFC").split(/[/\\]/).at(-1) ?? "";
  const { stem, ending } = splitName(last.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim());
  return stem.slice(0, 200).join("") + ending || "file";
}

/** Only letters, digits and "-._", which mean nothing else in an address, in Markdown or on a disk. */
function toAddressName(name: string): string {
  const { stem, ending } = splitName(name.replace(/[^\p{L}\p{M}\p{N}._]+/gu, "-"));
  const words = stem
    .slice(0, 60)
    .join("")
    .replace(/^[-.]+|[-.]+$/g, "");
  return (words || "file") + ending.toLowerCase();
}

/** The part before the ending comes in letters, so that a cut never leaves half of one. */
function splitName(name: string): { stem: string[]; ending: string } {
  const at = name.length - fileEnding(name).length;
  return { stem: Array.from(name.slice(0, at)), ending: name.slice(at) };
}

function sizeOf(path: string): number | null {
  const found = lstatSync(path, { throwIfNoEntry: false });
  return found?.isFile() ? found.size : null;
}

/** Writes a file so that nobody ever finds half of it. */
function writeWhole(path: string, content: Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const part = `${path}.${randomUUID()}.part`;
  try {
    writeFileSync(part, content, { mode: 0o600 });
    renameSync(part, path);
  } finally {
    rmSync(part, { force: true });
  }
}

interface DiskStoredFile {
  storedName: string;
  sizeBytes: number;
  mtimeMs: number;
}

/** Lists validated regular files in `filesDir` with their sizes and modification times. */
function statStoredFiles(filesDir: string | null): DiskStoredFile[] {
  if (!filesDir || !existsSync(filesDir)) return [];
  const entries = readdirSync(filesDir);
  const files: DiskStoredFile[] = [];
  for (const name of entries) {
    if (!STORED_NAME_RE.test(name)) continue;
    const lst = lstatSync(join(filesDir, name), { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
    files.push({ storedName: name, sizeBytes: lst.size, mtimeMs: lst.mtimeMs });
  }
  return files;
}

/** Size of the SQLite database file (including any active `-wal` sidecar) on disk. */
export function getDatabaseSizeBytes(dbPath: string): number {
  if (dbPath === ":memory:") return 0;
  const resolved = resolve(dbPath);
  return (sizeOf(resolved) ?? 0) + (sizeOf(`${resolved}-wal`) ?? 0);
}

/** Count and combined byte size of stored files in `filesDir` without scanning SQLite. */
export function getStoredFilesTotals(filesDir: string | null): {
  fileCount: number;
  totalFilesBytes: number;
} {
  const files = statStoredFiles(filesDir);
  let totalFilesBytes = 0;
  for (const file of files) totalFilesBytes += file.sizeBytes;
  return { fileCount: files.length, totalFilesBytes };
}

interface FileMention {
  storedName: string;
  name: string;
}

/**
 * Extracts `/files/<id>/<name>` mentions from a text, matching against `diskSet` when provided so
 * trailing sentence punctuation (such as `See /files/<id>/report.pdf.`) resolves cleanly.
 */
function extractFileMentions(
  text: string | null | undefined,
  diskSet?: ReadonlySet<string>,
): FileMention[] {
  if (!text?.includes("/files/")) return [];
  const out: FileMention[] = [];
  for (const { id, rawName, stripped } of scanEmbeddedFileAddresses(text)) {
    const candidates = stripped && stripped !== rawName ? [stripped, rawName] : [rawName];
    const parsedCandidates: FileMention[] = [];
    for (const candidateName of candidates) {
      const parsed = readFileAddress(`/files/${id}/${candidateName}`);
      if (!parsed) continue;
      const storedName = `${parsed.id}${fileEnding(parsed.name)}`;
      if (!STORED_NAME_RE.test(storedName)) continue;
      parsedCandidates.push({ storedName, name: parsed.name });
    }
    if (parsedCandidates.length === 0) continue;
    if (diskSet) {
      const onDisk = parsedCandidates.find((c) => diskSet.has(c.storedName));
      if (onDisk) out.push(onDisk);
    } else {
      // Without a disk set, prefer the delimiter-stripped candidate (index 0)
      const first = parsedCandidates[0];
      if (first) out.push(first);
    }
  }
  return out;
}

/** Computes active undone event sequences matching `undoState.ts` without importing `CoreContext`. */
function readActiveUndoneSeqs(db: DatabaseSync): Set<number> {
  const undoRows = db
    .prepare("SELECT seq, undoes_seq FROM event_log WHERE undoes_seq IS NOT NULL ORDER BY seq DESC")
    .all() as Array<{ seq: number; undoes_seq: number }>;
  const undoneSeqs = new Set<number>();
  for (const row of undoRows) {
    if (!undoneSeqs.has(row.seq)) {
      undoneSeqs.add(row.undoes_seq);
    }
  }
  return undoneSeqs;
}

/**
 * Inspects disk storage for the database and `<dbDir>/files/`, mapping each stored file to every
 * item, comment, page, older page version, template, Space, Trash record, pending proposal, and
 * undoable history change that references it.
 */
export function inspectFileStorage(
  db: DatabaseSync,
  dbPath: string,
  filesDir: string | null,
  options: { now?: Date; offsiteBackupDir?: string | null } = {},
): FileStorageSummary {
  const databaseSizeBytes = getDatabaseSizeBytes(dbPath);
  const diskFiles = statStoredFiles(filesDir);
  const nowMs = (options.now ?? new Date()).getTime();
  const offsiteBackupDir = options.offsiteBackupDir ?? null;

  if (diskFiles.length === 0) {
    return {
      databaseSizeBytes,
      fileCount: 0,
      totalBytes: 0,
      unusedCount: 0,
      unusedBytes: 0,
      recentUnusedCount: 0,
      recentUnusedBytes: 0,
      unusedMinAgeDays: UNUSED_FILE_MIN_AGE_DAYS,
      offsiteBackupDir,
      files: [],
    };
  }

  const diskSet = new Set(diskFiles.map((f) => f.storedName));
  const usagesByFile = new Map<string, FileUsageRef[]>();
  const seenUsageKey = new Set<string>();
  const bestNameByFile = new Map<string, string>();
  const referencedInContent = new Set<string>();
  const referencedInUndoableEvent = new Set<string>();

  const spacesById = new Map<string, { name: string; slug: string; deleted: boolean }>();
  const spaceRows = db.prepare("SELECT id, name, slug, deleted_at FROM spaces").all() as Array<{
    id: string;
    name: string;
    slug: string;
    deleted_at: string | null;
  }>;
  for (const s of spaceRows) {
    spacesById.set(s.id, { name: s.name, slug: s.slug, deleted: s.deleted_at !== null });
  }

  const spaceMeta = (spaceId: string | null) => {
    const found = spaceId ? spacesById.get(spaceId) : undefined;
    return {
      spaceName: found?.name ?? null,
      spaceSlug: found?.slug ?? null,
    };
  };

  const rememberName = (mention: FileMention) => {
    if (!bestNameByFile.has(mention.storedName)) {
      bestNameByFile.set(mention.storedName, mention.name);
    }
  };

  const addUsage = (storedName: string, usage: FileUsageRef) => {
    const key = `${storedName}:${usage.kind}:${usage.id}`;
    if (seenUsageKey.has(key)) return;
    seenUsageKey.add(key);
    let list = usagesByFile.get(storedName);
    if (!list) {
      list = [];
      usagesByFile.set(storedName, list);
    }
    list.push(usage);
  };

  const scanTexts = (texts: ReadonlyArray<string | null | undefined>): Set<string> => {
    const matched = new Set<string>();
    for (const text of texts) {
      for (const mention of extractFileMentions(text, diskSet)) {
        rememberName(mention);
        matched.add(mention.storedName);
      }
    }
    return matched;
  };

  // 1. Items (active, archived, and Trash)
  const itemRows = db
    .prepare(
      `SELECT id, space_id, title, description, waiting_note, fields_json, meta_json, archived_at, deleted_at
       FROM items
       WHERE title LIKE '%/files/%' OR description LIKE '%/files/%' OR waiting_note LIKE '%/files/%'
          OR fields_json LIKE '%/files/%' OR meta_json LIKE '%/files/%'
       ORDER BY deleted_at IS NOT NULL ASC, archived_at IS NOT NULL ASC, updated_at DESC`,
    )
    .all() as Array<{
    id: string;
    space_id: string | null;
    title: string;
    description: string;
    waiting_note: string | null;
    fields_json: string;
    meta_json: string;
    archived_at: string | null;
    deleted_at: string | null;
  }>;
  for (const row of itemRows) {
    const matched = scanTexts([
      row.title,
      row.description,
      row.waiting_note,
      row.fields_json,
      row.meta_json,
    ]);
    const sm = spaceMeta(row.space_id);
    for (const storedName of matched) {
      referencedInContent.add(storedName);
      addUsage(storedName, {
        kind: "item",
        id: row.id,
        title: row.title || "Untitled item",
        spaceId: row.space_id,
        spaceName: sm.spaceName,
        spaceSlug: sm.spaceSlug,
        ...(row.archived_at ? { archived: true } : {}),
        ...(row.deleted_at ? { inTrash: true } : {}),
      });
    }
  }

  // 2. Item comments (active and deleted)
  const commentRows = db
    .prepare(
      `SELECT c.id, c.item_id, c.body, c.deleted_at,
              i.id AS existing_item_id, i.title AS item_title, i.space_id,
              i.archived_at, i.deleted_at AS item_deleted_at
       FROM item_comments c
       LEFT JOIN items i ON i.id = c.item_id
       WHERE c.body LIKE '%/files/%'
       ORDER BY c.deleted_at IS NOT NULL ASC, c.created_at DESC`,
    )
    .all() as Array<{
    id: string;
    item_id: string;
    body: string;
    deleted_at: string | null;
    existing_item_id: string | null;
    item_title: string | null;
    space_id: string | null;
    archived_at: string | null;
    item_deleted_at: string | null;
  }>;
  for (const row of commentRows) {
    const matched = scanTexts([row.body]);
    const sm = spaceMeta(row.space_id);
    const inTrash = row.deleted_at !== null || row.item_deleted_at !== null;
    for (const storedName of matched) {
      referencedInContent.add(storedName);
      if (row.existing_item_id) {
        addUsage(storedName, {
          kind: "item",
          id: row.item_id,
          title: row.item_title || "Untitled item",
          spaceId: row.space_id,
          spaceName: sm.spaceName,
          spaceSlug: sm.spaceSlug,
          inComment: true,
          ...(row.archived_at ? { archived: true } : {}),
          ...(inTrash ? { inTrash: true } : {}),
        });
      }
    }
  }

  // 3. Pages (active and Trash, including daily logs)
  const pageRows = db
    .prepare(
      `SELECT id, space_id, kind, date_key, title, content_md, deleted_at
       FROM pages
       WHERE title LIKE '%/files/%' OR content_md LIKE '%/files/%'
       ORDER BY deleted_at IS NOT NULL ASC, updated_at DESC`,
    )
    .all() as Array<{
    id: string;
    space_id: string | null;
    kind: "doc" | "daily_log";
    date_key: string | null;
    title: string;
    content_md: string;
    deleted_at: string | null;
  }>;
  for (const row of pageRows) {
    const matched = scanTexts([row.title, row.content_md]);
    const sm = spaceMeta(row.space_id);
    const title =
      row.title ||
      (row.kind === "daily_log" && row.date_key ? `Daily log (${row.date_key})` : "Untitled page");
    for (const storedName of matched) {
      referencedInContent.add(storedName);
      addUsage(storedName, {
        kind: "page",
        id: row.id,
        title,
        spaceId: row.space_id,
        spaceName: sm.spaceName,
        spaceSlug: sm.spaceSlug,
        pageKind: row.kind,
        dateKey: row.date_key,
        ...(row.deleted_at ? { inTrash: true } : {}),
      });
    }
  }

  // 4. Page revisions (older versions)
  const revisionRows = db
    .prepare(
      `SELECT r.page_id, r.title, r.content_md,
              p.id AS existing_page_id, p.title AS page_title, p.space_id, p.kind, p.date_key, p.deleted_at
       FROM page_revisions r
       LEFT JOIN pages p ON p.id = r.page_id
       WHERE r.title LIKE '%/files/%' OR r.content_md LIKE '%/files/%'
       ORDER BY r.version DESC`,
    )
    .all() as Array<{
    page_id: string;
    title: string;
    content_md: string;
    existing_page_id: string | null;
    page_title: string | null;
    space_id: string | null;
    kind: "doc" | "daily_log" | null;
    date_key: string | null;
    deleted_at: string | null;
  }>;
  for (const row of revisionRows) {
    const matched = scanTexts([row.title, row.content_md]);
    const sm = spaceMeta(row.space_id);
    const title =
      row.page_title ||
      row.title ||
      (row.kind === "daily_log" && row.date_key ? `Daily log (${row.date_key})` : "Untitled page");
    for (const storedName of matched) {
      referencedInContent.add(storedName);
      if (row.existing_page_id && !seenUsageKey.has(`${storedName}:page:${row.page_id}`)) {
        addUsage(storedName, {
          kind: "page_revision",
          id: row.page_id,
          title,
          spaceId: row.space_id,
          spaceName: sm.spaceName,
          spaceSlug: sm.spaceSlug,
          ...(row.kind ? { pageKind: row.kind } : {}),
          dateKey: row.date_key,
          ...(row.deleted_at ? { inTrash: true } : {}),
        });
      }
    }
  }

  // 5. Spaces and Space item templates
  const spaceFileRows = db
    .prepare(
      `SELECT id, name, slug, description, settings_json, deleted_at
       FROM spaces
       WHERE description LIKE '%/files/%' OR settings_json LIKE '%/files/%'`,
    )
    .all() as Array<{
    id: string;
    name: string;
    slug: string;
    description: string;
    settings_json: string;
    deleted_at: string | null;
  }>;
  for (const row of spaceFileRows) {
    const allMatched = scanTexts([row.description, row.settings_json]);
    for (const storedName of allMatched) referencedInContent.add(storedName);

    const parsedSettings = safeJsonParse<Record<string, unknown>>(row.settings_json, {});
    const rawTemplates = Array.isArray(parsedSettings.itemTemplates)
      ? parsedSettings.itemTemplates
      : [];
    const matchedInTemplates = new Set<string>();
    for (const tpl of rawTemplates) {
      if (!tpl || typeof tpl !== "object") continue;
      const rec = tpl as Record<string, unknown>;
      const tplMatched = scanTexts([JSON.stringify(rec)]);
      const tplId = typeof rec.id === "string" ? rec.id : `${row.id}:template`;
      const tplName =
        typeof rec.name === "string" && rec.name.trim() ? rec.name : "Untitled template";
      for (const storedName of tplMatched) {
        matchedInTemplates.add(storedName);
        addUsage(storedName, {
          kind: "item_template",
          id: tplId,
          title: tplName,
          spaceId: row.id,
          spaceName: row.name,
          spaceSlug: row.slug,
          ...(row.deleted_at ? { inTrash: true } : {}),
        });
      }
    }

    const { itemTemplates: _omitTemplates, ...otherSettings } = parsedSettings;
    const otherMatched = scanTexts([row.description, JSON.stringify(otherSettings)]);
    for (const storedName of allMatched) {
      if (otherMatched.has(storedName) || !matchedInTemplates.has(storedName)) {
        addUsage(storedName, {
          kind: "space",
          id: row.id,
          title: row.name,
          spaceId: row.id,
          spaceName: row.name,
          spaceSlug: row.slug,
          ...(row.deleted_at ? { inTrash: true } : {}),
        });
      }
    }
  }

  // 6. App state (including user page templates)
  const appStateRows = db
    .prepare("SELECT key, value_json FROM app_state WHERE value_json LIKE '%/files/%'")
    .all() as Array<{ key: string; value_json: string }>;
  for (const row of appStateRows) {
    const allMatched = scanTexts([row.value_json]);
    for (const storedName of allMatched) referencedInContent.add(storedName);

    if (row.key === "page_templates") {
      const parsed = safeJsonParse<unknown>(row.value_json, []);
      if (Array.isArray(parsed)) {
        for (const tpl of parsed) {
          if (!tpl || typeof tpl !== "object") continue;
          const rec = tpl as Record<string, unknown>;
          const tplMatched = scanTexts([JSON.stringify(rec)]);
          const tplId = typeof rec.id === "string" ? rec.id : "page_template";
          const tplName =
            typeof rec.name === "string" && rec.name.trim() ? rec.name : "Untitled template";
          for (const storedName of tplMatched) {
            addUsage(storedName, {
              kind: "page_template",
              id: tplId,
              title: tplName,
              spaceId: null,
              spaceName: null,
              spaceSlug: null,
            });
          }
        }
      }
    }
  }

  // 7. Habits & habit entries
  const habitRows = db
    .prepare(
      `SELECT id, space_id, title, description, deleted_at
       FROM habits
       WHERE title LIKE '%/files/%' OR description LIKE '%/files/%'`,
    )
    .all() as Array<{
    id: string;
    space_id: string | null;
    title: string;
    description: string;
    deleted_at: string | null;
  }>;
  for (const row of habitRows) {
    const matched = scanTexts([row.title, row.description]);
    const sm = spaceMeta(row.space_id);
    for (const storedName of matched) {
      referencedInContent.add(storedName);
      addUsage(storedName, {
        kind: "habit",
        id: row.id,
        title: row.title || "Untitled habit",
        spaceId: row.space_id,
        spaceName: sm.spaceName,
        spaceSlug: sm.spaceSlug,
        ...(row.deleted_at ? { inTrash: true } : {}),
      });
    }
  }

  const habitEntryRows = db
    .prepare(
      `SELECT e.habit_id, e.note, h.id AS existing_habit_id, h.title, h.space_id, h.deleted_at
       FROM habit_entries e
       LEFT JOIN habits h ON h.id = e.habit_id
       WHERE e.note LIKE '%/files/%'`,
    )
    .all() as Array<{
    habit_id: string;
    note: string;
    existing_habit_id: string | null;
    title: string | null;
    space_id: string | null;
    deleted_at: string | null;
  }>;
  for (const row of habitEntryRows) {
    const matched = scanTexts([row.note]);
    const sm = spaceMeta(row.space_id);
    for (const storedName of matched) {
      referencedInContent.add(storedName);
      if (row.existing_habit_id) {
        addUsage(storedName, {
          kind: "habit",
          id: row.habit_id,
          title: row.title || "Untitled habit",
          spaceId: row.space_id,
          spaceName: sm.spaceName,
          spaceSlug: sm.spaceSlug,
          ...(row.deleted_at ? { inTrash: true } : {}),
        });
      }
    }
  }

  // 8. Cycles
  const cycleRows = db
    .prepare(
      `SELECT id, space_id, name, description, deleted_at
       FROM cycles
       WHERE name LIKE '%/files/%' OR description LIKE '%/files/%'`,
    )
    .all() as Array<{
    id: string;
    space_id: string;
    name: string;
    description: string;
    deleted_at: string | null;
  }>;
  for (const row of cycleRows) {
    const matched = scanTexts([row.name, row.description]);
    const sm = spaceMeta(row.space_id);
    for (const storedName of matched) {
      referencedInContent.add(storedName);
      addUsage(storedName, {
        kind: "cycle",
        id: row.id,
        title: row.name || "Untitled cycle",
        spaceId: row.space_id,
        spaceName: sm.spaceName,
        spaceSlug: sm.spaceSlug,
        ...(row.deleted_at ? { inTrash: true } : {}),
      });
    }
  }

  // 9. Focus sessions
  const focusRows = db
    .prepare(
      `SELECT id, space_id, label, note, deleted_at
       FROM focus_sessions
       WHERE label LIKE '%/files/%' OR note LIKE '%/files/%'`,
    )
    .all() as Array<{
    id: string;
    space_id: string | null;
    label: string;
    note: string;
    deleted_at: string | null;
  }>;
  for (const row of focusRows) {
    const matched = scanTexts([row.label, row.note]);
    const sm = spaceMeta(row.space_id);
    for (const storedName of matched) {
      referencedInContent.add(storedName);
      addUsage(storedName, {
        kind: "focus",
        id: row.id,
        title: row.label || "Focus session",
        spaceId: row.space_id,
        spaceName: sm.spaceName,
        spaceSlug: sm.spaceSlug,
        ...(row.deleted_at ? { inTrash: true } : {}),
      });
    }
  }

  // 10. Pending / in-flight approvals
  const proposalRows = db
    .prepare(
      `SELECT id, space_id, title, payload_json, result_json
       FROM proposals
       WHERE status IN ('pending', 'approved')
         AND (title LIKE '%/files/%' OR payload_json LIKE '%/files/%' OR result_json LIKE '%/files/%')`,
    )
    .all() as Array<{
    id: string;
    space_id: string | null;
    title: string;
    payload_json: string;
    result_json: string | null;
  }>;
  for (const row of proposalRows) {
    const matched = scanTexts([row.title, row.payload_json, row.result_json]);
    const sm = spaceMeta(row.space_id);
    for (const storedName of matched) {
      referencedInContent.add(storedName);
      addUsage(storedName, {
        kind: "proposal",
        id: row.id,
        title: row.title || "Pending approval",
        spaceId: row.space_id,
        spaceName: sm.spaceName,
        spaceSlug: sm.spaceSlug,
      });
    }
  }

  // 11. Undoable changes in event_log (never pin files for redacted, non-reversible, or already-undone events)
  const undoneSeqs = readActiveUndoneSeqs(db);
  const eventRows = db
    .prepare(
      `SELECT seq, action, patch_before_json, patch_after_json
       FROM event_log
       WHERE redacted_at IS NULL
         AND (patch_before_json LIKE '%/files/%' OR patch_after_json LIKE '%/files/%')
       ORDER BY seq DESC`,
    )
    .all() as Array<{
    seq: number;
    action: string;
    patch_before_json: string | null;
    patch_after_json: string | null;
  }>;
  for (const row of eventRows) {
    // Remember display names from unredacted history so even unused files keep a readable name
    scanTexts([row.patch_before_json, row.patch_after_json]);
    if (
      row.patch_before_json?.includes("/files/") &&
      isReversibleEvent(row.action, row.patch_before_json) &&
      !undoneSeqs.has(row.seq)
    ) {
      for (const mention of extractFileMentions(row.patch_before_json, diskSet)) {
        referencedInUndoableEvent.add(mention.storedName);
      }
    }
  }

  let totalBytes = 0;
  let unusedCount = 0;
  let unusedBytes = 0;
  let recentUnusedCount = 0;
  let recentUnusedBytes = 0;

  const files: StoredFileEntry[] = diskFiles.map((disk) => {
    totalBytes += disk.sizeBytes;
    const id = disk.storedName.slice(0, 32);
    const ending = disk.storedName.slice(32);
    const displayName = bestNameByFile.get(disk.storedName) ?? null;
    const safeAddressName =
      displayName && fileEnding(toAddressName(displayName)) === ending
        ? toAddressName(displayName)
        : `file${ending}`;
    const address = `/files/${id}/${encodeURIComponent(safeAddressName)}`;
    const usages = usagesByFile.get(disk.storedName) ?? [];

    let status: StoredFileStatus;
    if (referencedInContent.has(disk.storedName)) {
      status = "used";
    } else if (referencedInUndoableEvent.has(disk.storedName)) {
      status = "undo_history";
    } else if (nowMs - disk.mtimeMs > UNUSED_FILE_MIN_AGE_MS) {
      status = "unused";
      unusedCount += 1;
      unusedBytes += disk.sizeBytes;
    } else {
      status = "recent_unused";
      recentUnusedCount += 1;
      recentUnusedBytes += disk.sizeBytes;
    }

    return {
      storedName: disk.storedName,
      name: displayName,
      address,
      sizeBytes: disk.sizeBytes,
      addedAt: new Date(disk.mtimeMs).toISOString(),
      usages,
      status,
    };
  });

  files.sort(
    (a, b) =>
      b.sizeBytes - a.sizeBytes ||
      b.addedAt.localeCompare(a.addedAt) ||
      a.storedName.localeCompare(b.storedName),
  );

  return {
    databaseSizeBytes,
    fileCount: files.length,
    totalBytes,
    unusedCount,
    unusedBytes,
    recentUnusedCount,
    recentUnusedBytes,
    unusedMinAgeDays: UNUSED_FILE_MIN_AGE_DAYS,
    offsiteBackupDir,
    files,
  };
}

/**
 * Deletes only files that are genuinely unreferenced across all live/archived texts, comments,
 * templates, older page versions, Trash, pending approvals, and undoable changes, and were added
 * more than 30 days ago. Strictly human-only.
 */
export function deleteUnusedFiles(
  core: B4WorkCore,
  options: MutationOptions = {},
): CleanupUnusedFilesResult {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can delete unused files.");
  }
  const before = core.getFileStorage(options);
  const eligible = before.files.filter((f) => f.status === "unused");
  if (eligible.length === 0) {
    return { deletedCount: 0, freedBytes: 0, storage: before };
  }
  const sizeByName = new Map(eligible.map((f) => [f.storedName, f.sizeBytes]));
  const deleted = deleteStoredFiles(
    core.filesDir,
    eligible.map((f) => f.storedName),
  );
  let freedBytes = 0;
  for (const name of deleted) freedBytes += sizeByName.get(name) ?? 0;
  const storage = core.getFileStorage(options);
  return {
    deletedCount: deleted.length,
    freedBytes,
    storage,
  };
}

export interface MissingFileReference {
  storedName: string;
  name: string;
}

export interface FilesHealthReport {
  fileCount: number;
  totalBytes: number;
  missingFiles: MissingFileReference[];
}

/**
 * Read-only, non-mutating check for `b4work doctor`: counts files and combined size in `filesDir`,
 * and checks whether any live or archived text mentions a file that is missing on disk.
 */
export function inspectFilesHealth(
  db: DatabaseSync | null,
  existingTables: ReadonlySet<string> | null,
  filesDir: string | null,
): FilesHealthReport {
  const diskFiles = statStoredFiles(filesDir);
  let totalBytes = 0;
  const diskSet = new Set<string>();
  for (const f of diskFiles) {
    totalBytes += f.sizeBytes;
    diskSet.add(f.storedName);
  }

  const missingByStored = new Map<string, MissingFileReference>();
  if (db && existingTables) {
    const checkText = (text: string | null | undefined) => {
      if (!text?.includes("/files/")) return;
      for (const { id, rawName, stripped } of scanEmbeddedFileAddresses(text)) {
        const candidates = stripped && stripped !== rawName ? [rawName, stripped] : [rawName];
        const parsedCandidates: FileMention[] = [];
        for (const candidateName of candidates) {
          const parsed = readFileAddress(`/files/${id}/${candidateName}`);
          if (!parsed) continue;
          const storedName = `${parsed.id}${fileEnding(parsed.name)}`;
          if (!STORED_NAME_RE.test(storedName)) continue;
          parsedCandidates.push({ storedName, name: parsed.name });
        }
        if (parsedCandidates.length === 0) continue;
        if (parsedCandidates.some((c) => diskSet.has(c.storedName))) continue;
        const preferred = parsedCandidates.at(-1);
        if (preferred && !missingByStored.has(preferred.storedName)) {
          missingByStored.set(preferred.storedName, preferred);
        }
      }
    };

    const queries: ReadonlyArray<{ table: string; sql: string; cols: readonly string[] }> = [
      {
        table: "items",
        sql: `SELECT title, description, waiting_note, fields_json, meta_json FROM items
              WHERE deleted_at IS NULL
                AND (title LIKE '%/files/%' OR description LIKE '%/files/%'
                     OR waiting_note LIKE '%/files/%' OR fields_json LIKE '%/files/%'
                     OR meta_json LIKE '%/files/%')`,
        cols: ["title", "description", "waiting_note", "fields_json", "meta_json"],
      },
      {
        table: "item_comments",
        sql: `SELECT c.body FROM item_comments c
              JOIN items i ON i.id = c.item_id
              WHERE c.deleted_at IS NULL AND i.deleted_at IS NULL AND c.body LIKE '%/files/%'`,
        cols: ["body"],
      },
      {
        table: "pages",
        sql: `SELECT title, content_md FROM pages
              WHERE deleted_at IS NULL AND (title LIKE '%/files/%' OR content_md LIKE '%/files/%')`,
        cols: ["title", "content_md"],
      },
      {
        table: "spaces",
        sql: `SELECT description, settings_json FROM spaces
              WHERE deleted_at IS NULL AND (description LIKE '%/files/%' OR settings_json LIKE '%/files/%')`,
        cols: ["description", "settings_json"],
      },
      {
        table: "habits",
        sql: `SELECT title, description FROM habits
              WHERE deleted_at IS NULL AND (title LIKE '%/files/%' OR description LIKE '%/files/%')`,
        cols: ["title", "description"],
      },
      {
        table: "habit_entries",
        sql: `SELECT e.note FROM habit_entries e
              JOIN habits h ON h.id = e.habit_id
              WHERE h.deleted_at IS NULL AND e.note LIKE '%/files/%'`,
        cols: ["note"],
      },
      {
        table: "cycles",
        sql: `SELECT name, description FROM cycles
              WHERE deleted_at IS NULL AND (name LIKE '%/files/%' OR description LIKE '%/files/%')`,
        cols: ["name", "description"],
      },
      {
        table: "focus_sessions",
        sql: `SELECT label, note FROM focus_sessions
              WHERE deleted_at IS NULL AND (label LIKE '%/files/%' OR note LIKE '%/files/%')`,
        cols: ["label", "note"],
      },
      {
        table: "app_state",
        sql: `SELECT value_json FROM app_state WHERE key = 'page_templates' AND value_json LIKE '%/files/%'`,
        cols: ["value_json"],
      },
    ];

    for (const q of queries) {
      if (!existingTables.has(q.table)) continue;
      if (q.table === "item_comments" && !existingTables.has("items")) continue;
      if (q.table === "habit_entries" && !existingTables.has("habits")) continue;
      const rows = db.prepare(q.sql).all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        for (const col of q.cols) {
          const val = row[col];
          if (typeof val === "string") checkText(val);
        }
      }
    }
  }

  return {
    fileCount: diskFiles.length,
    totalBytes,
    missingFiles: [...missingByStored.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}
