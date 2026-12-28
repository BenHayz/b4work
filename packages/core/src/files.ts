import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type AddedFile, fileEnding, MAX_FILE_BYTES, readFileAddress } from "@b4work/contracts";
import type { B4WorkCore } from "./b4work.ts";
import type { CoreContext } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { describeFolderFsError, translateFolderFsError } from "./mirrorPaths.ts";
import { getAgentAccess } from "./modules.ts";

/*
 * Pictures and other files that are part of a text, in a folder beside the database. Each one is
 * named after its content. So a file never changes, adding it twice keeps it once, and whoever goes
 * back to an older text or backup finds the files that belong to it.
 */

const STORED_NAME_RE = /^[0-9a-f]{32}(?:\.[a-z0-9]{1,10})?$/;
const EMBEDDED_FILE_ADDRESS_RE = /\/files\/([0-9a-f]{32})\/([^\s/\\?#"'<>()[\]{}]+)/g;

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
  for (const match of text.matchAll(EMBEDDED_FILE_ADDRESS_RE)) {
    const id = match[1];
    const rawName = match[2];
    if (!id || !rawName) continue;
    const stripped = rawName.replace(/[,.;:!?]+$/, "");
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
  if (sizeOf(path) !== content.byteLength) writeWhole(path, content);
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
 * Checks whether a scoped agent may read the file at `address`:
 * - Allowed when referenced in any active entity inside an accessible Space (or global when enabled).
 * - Refused (`403 MODULE_DISABLED`) when actively referenced only inside closed Space(s) or No Space
 *   under `per_space`.
 * - Hidden (`"hidden"` → 404) when referenced only in Trash, old page revisions, raw event history,
 *   or internal app state.
 * - Allowed when unreferenced in SQLite (e.g., freshly uploaded via `POST /api/files` before being
 *   attached to an item or page), provided agents are enabled in at least one Space or globally.
 */
export function checkAgentFileAccess(
  ctx: CoreContext,
  address: string,
  resolveProposalSpaces?: (proposal: {
    spaceId: string | null;
    commandId: string;
    payload: Record<string, unknown>;
  }) => Array<string | null>,
): "allow" | "hidden" {
  const access = getAgentAccess(ctx);
  if (!access.allowsGlobal && access.allowedSpaceIds.size === 0) {
    throw new B4WorkError("MODULE_DISABLED", "Agents are not turned on in any Space.", {
      moduleId: "agents",
      spaceId: null,
    });
  }
  const parsed = readFileAddress(address);
  if (!parsed) return "allow";
  const stored = `${parsed.id}${fileEnding(parsed.name)}`;
  if (!STORED_NAME_RE.test(stored)) return "allow";

  const likePattern = `%/files/${parsed.id}/%`;
  let blockedSpaceId: string | null | undefined;
  const noteBlocked = (spaceId: string | null) => {
    if (blockedSpaceId === undefined || (blockedSpaceId === null && spaceId !== null)) {
      blockedSpaceId = spaceId;
    }
  };
  const inspectRows = (
    rows: ReadonlyArray<{ space_id: string | null; texts: ReadonlyArray<unknown> }>,
  ): boolean => {
    for (const row of rows) {
      let matched = false;
      for (const val of row.texts) {
        if (typeof val === "string" && extractStoredFileNames(val).has(stored)) {
          matched = true;
          break;
        }
      }
      if (!matched) continue;
      if (access.canAccessSpace(row.space_id)) return true;
      noteBlocked(row.space_id);
    }
    return false;
  };

  const activeQueries: Array<{ sql: string; cols: string[] }> = [
    {
      sql: `SELECT i.space_id, i.title, i.description, i.waiting_note, i.fields_json, i.meta_json
            FROM items i
            LEFT JOIN spaces s ON s.id = i.space_id
            WHERE i.deleted_at IS NULL
              AND (i.space_id IS NULL OR s.deleted_at IS NULL)
              AND (i.title LIKE ? OR i.description LIKE ? OR i.waiting_note LIKE ? OR i.fields_json LIKE ? OR i.meta_json LIKE ?)`,
      cols: ["title", "description", "waiting_note", "fields_json", "meta_json"],
    },
    {
      sql: `SELECT i.space_id, c.body
            FROM item_comments c
            INNER JOIN items i ON i.id = c.item_id
            LEFT JOIN spaces s ON s.id = i.space_id
            WHERE c.deleted_at IS NULL
              AND i.deleted_at IS NULL
              AND (i.space_id IS NULL OR s.deleted_at IS NULL)
              AND c.body LIKE ?`,
      cols: ["body"],
    },
    {
      sql: `SELECT p.space_id, p.title, p.content_md
            FROM pages p
            LEFT JOIN spaces s ON s.id = p.space_id
            WHERE p.deleted_at IS NULL
              AND (p.space_id IS NULL OR s.deleted_at IS NULL)
              AND (p.title LIKE ? OR p.content_md LIKE ?)`,
      cols: ["title", "content_md"],
    },
    {
      sql: `SELECT s.id AS space_id, s.description, s.settings_json
            FROM spaces s
            WHERE s.deleted_at IS NULL
              AND (s.description LIKE ? OR s.settings_json LIKE ?)`,
      cols: ["description", "settings_json"],
    },
    {
      sql: `SELECT h.space_id, h.title, h.description
            FROM habits h
            LEFT JOIN spaces s ON s.id = h.space_id
            WHERE h.deleted_at IS NULL
              AND (h.space_id IS NULL OR s.deleted_at IS NULL)
              AND (h.title LIKE ? OR h.description LIKE ?)`,
      cols: ["title", "description"],
    },
    {
      sql: `SELECT h.space_id, he.note
            FROM habit_entries he
            INNER JOIN habits h ON h.id = he.habit_id
            LEFT JOIN spaces s ON s.id = h.space_id
            WHERE h.deleted_at IS NULL
              AND (h.space_id IS NULL OR s.deleted_at IS NULL)
              AND he.note LIKE ?`,
      cols: ["note"],
    },
    {
      sql: `SELECT c.space_id, c.name, c.description
            FROM cycles c
            INNER JOIN spaces s ON s.id = c.space_id
            WHERE c.deleted_at IS NULL
              AND s.deleted_at IS NULL
              AND (c.name LIKE ? OR c.description LIKE ?)`,
      cols: ["name", "description"],
    },
    {
      sql: `SELECT COALESCE(i.space_id, f.space_id) AS space_id, f.label, f.note
            FROM focus_sessions f
            LEFT JOIN items i ON i.id = f.item_id AND i.deleted_at IS NULL
            LEFT JOIN spaces s ON s.id = COALESCE(i.space_id, f.space_id)
            WHERE f.deleted_at IS NULL
              AND (COALESCE(i.space_id, f.space_id) IS NULL OR s.deleted_at IS NULL)
              AND (f.label LIKE ? OR f.note LIKE ?)`,
      cols: ["label", "note"],
    },
  ];

  for (const { sql, cols } of activeQueries) {
    const rows = ctx.conn.db.prepare(sql).all(...cols.map(() => likePattern)) as Array<
      Record<string, unknown>
    >;
    if (
      inspectRows(
        rows.map((r) => ({
          space_id: (r.space_id as string | null) ?? null,
          texts: cols.map((col) => r[col]),
        })),
      )
    ) {
      return "allow";
    }
  }

  // Proposals can touch multiple Spaces via payload_json.
  const proposalRows = ctx.conn.db
    .prepare(
      `SELECT p.space_id, p.command_id, p.title, p.payload_json, p.result_json
       FROM proposals p
       LEFT JOIN spaces s ON s.id = p.space_id
       WHERE (p.space_id IS NULL OR s.deleted_at IS NULL)
         AND (p.title LIKE ? OR p.payload_json LIKE ? OR p.result_json LIKE ?)`,
    )
    .all(likePattern, likePattern, likePattern) as Array<{
    space_id: string | null;
    command_id: string;
    title: string;
    payload_json: string;
    result_json: string | null;
  }>;
  for (const row of proposalRows) {
    const matched =
      extractStoredFileNames(row.title).has(stored) ||
      extractStoredFileNames(row.payload_json).has(stored) ||
      extractStoredFileNames(row.result_json).has(stored);
    if (!matched) continue;
    let payloadObj: Record<string, unknown> = {};
    try {
      const decoded = JSON.parse(row.payload_json) as unknown;
      if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
        payloadObj = decoded as Record<string, unknown>;
      }
    } catch {
      // Fall back to proposal.space_id
    }
    const spaceIds = resolveProposalSpaces
      ? resolveProposalSpaces({
          spaceId: row.space_id,
          commandId: row.command_id,
          payload: payloadObj,
        })
      : [row.space_id];
    const deniedSpace = spaceIds.find((sid) => !access.canAccessSpace(sid));
    if (deniedSpace === undefined) return "allow";
    noteBlocked(deniedSpace);
  }

  if (blockedSpaceId !== undefined) {
    ctx.assertAgentsAllowedForAgent(blockedSpaceId);
  }

  // Referenced only in Trash, old page revisions, raw event_log, or app_state → hide from agents.
  if (findReferencedStoredFiles(ctx.conn.db, new Set([stored])).has(stored)) {
    return "hidden";
  }

  return "allow";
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

export interface CopiedFiles {
  copied: number;
  failed: Array<{ filename: string; error: string }>;
}

/** Copies the files that another folder doesn't have yet. */
export async function copyNewFiles(from: string, to: string): Promise<CopiedFiles> {
  const localNames = listFiles(from);
  if (localNames.length === 0) return { copied: 0, failed: [] };
  let existingNames: string[];
  try {
    existingNames = await listFilesAsync(to);
  } catch (err) {
    throw translateFolderFsError(err, to, "read");
  }
  const there = new Set(existingNames);
  const failed: CopiedFiles["failed"] = [];
  let copied = 0;
  for (const name of localNames) {
    if (there.has(name)) continue;
    try {
      const content = await readFile(join(from, name));
      if (!name.startsWith(idOf(content))) throw new Error("The file is damaged");
      await mkdir(to, { recursive: true, mode: 0o700 });
      const path = join(to, name);
      const part = `${path}.${randomUUID()}.part`;
      try {
        await writeFile(part, content, { mode: 0o600 });
        await rename(part, path);
      } finally {
        try {
          await rm(part, { force: true });
        } catch {
          // Ignore cleanup errors on read-only/disconnected folders
        }
      }
      copied += 1;
    } catch (err) {
      const fsMessage = describeFolderFsError(err, to, "write");
      failed.push({
        filename: name,
        error: fsMessage ?? (err instanceof Error ? err.message : String(err)),
      });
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
