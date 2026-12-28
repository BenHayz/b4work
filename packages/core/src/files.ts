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
import { B4WorkError } from "./errors.ts";
import { describeFolderFsError, translateFolderFsError } from "./mirrorPaths.ts";
import type { AgentAccess } from "./modules.ts";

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
 * Checks whether an agent with `access` is allowed to read the file at `address` (#62).
 * When the agent sees only part of the workspace (closed Spaces or `per_space` mode), at least one
 * active text the agent is allowed to read must reference `/files/<id>/`. When the agent has full
 * workspace access, files that live ONLY in soft-deleted Trash records or older page revisions are
 * still refused, while freshly uploaded unreferenced files stay readable.
 */
export function isFileReadableByAgent(
  core: B4WorkCore,
  address: string,
  access: AgentAccess,
): boolean {
  const parsed = readFileAddress(address);
  if (!parsed) return false;
  const pattern = `%/files/${parsed.id}/%`;
  const db = core.conn.db;

  const hasReadableReference = (): boolean => {
    const itemRows = db
      .prepare(
        `SELECT i.space_id FROM items i
         LEFT JOIN spaces sp ON sp.id = i.space_id
         WHERE i.deleted_at IS NULL
           AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
           AND (i.title LIKE ? OR i.description LIKE ? OR i.waiting_note LIKE ?
                OR i.fields_json LIKE ? OR i.meta_json LIKE ?)`,
      )
      .all(pattern, pattern, pattern, pattern, pattern) as Array<{ space_id: string | null }>;
    if (itemRows.some((row) => access.canAccessSpace(row.space_id))) return true;

    const commentRows = db
      .prepare(
        `SELECT i.space_id FROM item_comments c
         JOIN items i ON i.id = c.item_id
         LEFT JOIN spaces sp ON sp.id = i.space_id
         WHERE c.deleted_at IS NULL AND i.deleted_at IS NULL
           AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
           AND c.body LIKE ?`,
      )
      .all(pattern) as Array<{ space_id: string | null }>;
    if (commentRows.some((row) => access.canAccessSpace(row.space_id))) return true;

    const pageRows = db
      .prepare(
        `SELECT p.space_id FROM pages p
         LEFT JOIN spaces sp ON sp.id = p.space_id
         WHERE p.deleted_at IS NULL
           AND (p.space_id IS NULL OR sp.deleted_at IS NULL)
           AND (p.title LIKE ? OR p.content_md LIKE ?)`,
      )
      .all(pattern, pattern) as Array<{ space_id: string | null }>;
    if (
      pageRows.some(
        (row) => access.canAccessSpace(row.space_id) && core.isModuleEnabled("pages", row.space_id),
      )
    ) {
      return true;
    }

    const spaceRows = db
      .prepare(
        `SELECT id FROM spaces
         WHERE deleted_at IS NULL AND (description LIKE ? OR settings_json LIKE ?)`,
      )
      .all(pattern, pattern) as Array<{ id: string }>;
    if (spaceRows.some((row) => access.canAccessSpace(row.id))) return true;

    const habitRows = db
      .prepare(
        `SELECT h.space_id FROM habits h
         LEFT JOIN spaces sp ON sp.id = h.space_id
         WHERE h.deleted_at IS NULL
           AND (h.space_id IS NULL OR sp.deleted_at IS NULL)
           AND (h.title LIKE ? OR h.description LIKE ?)`,
      )
      .all(pattern, pattern) as Array<{ space_id: string | null }>;
    if (
      habitRows.some(
        (row) =>
          access.canAccessSpace(row.space_id) && core.isModuleEnabled("habits", row.space_id),
      )
    ) {
      return true;
    }

    const habitEntryRows = db
      .prepare(
        `SELECT h.space_id FROM habit_entries e
         JOIN habits h ON h.id = e.habit_id
         LEFT JOIN spaces sp ON sp.id = h.space_id
         WHERE h.deleted_at IS NULL
           AND (h.space_id IS NULL OR sp.deleted_at IS NULL)
           AND e.note LIKE ?`,
      )
      .all(pattern) as Array<{ space_id: string | null }>;
    if (
      habitEntryRows.some(
        (row) =>
          access.canAccessSpace(row.space_id) && core.isModuleEnabled("habits", row.space_id),
      )
    ) {
      return true;
    }

    const cycleRows = db
      .prepare(
        `SELECT c.space_id FROM cycles c
         JOIN spaces sp ON sp.id = c.space_id
         WHERE c.deleted_at IS NULL AND sp.deleted_at IS NULL
           AND (c.name LIKE ? OR c.description LIKE ?)`,
      )
      .all(pattern, pattern) as Array<{ space_id: string }>;
    if (
      cycleRows.some(
        (row) =>
          access.canAccessSpace(row.space_id) && core.isModuleEnabled("cycles", row.space_id),
      )
    ) {
      return true;
    }

    const proposalRows = db
      .prepare(
        `SELECT p.space_id FROM proposals p
         LEFT JOIN spaces sp ON sp.id = p.space_id
         WHERE (p.space_id IS NULL OR sp.deleted_at IS NULL)
           AND (p.title LIKE ? OR p.payload_json LIKE ?)`,
      )
      .all(pattern, pattern) as Array<{ space_id: string | null }>;
    if (proposalRows.some((row) => access.canAccessSpace(row.space_id))) return true;

    return false;
  };

  if (hasReadableReference()) return true;

  // Under partial access (closed Spaces or per_space), require an active readable reference.
  if (!access.allowsGlobal || access.closedSpaceCount > 0) {
    return false;
  }

  // Under full access, still refuse files that are referenced ONLY in soft-deleted records or
  // older page revisions, while letting freshly uploaded unreferenced files stay readable.
  const hiddenOnly = Boolean(
    db
      .prepare(
        `SELECT 1 FROM items
         WHERE deleted_at IS NOT NULL
           AND (title LIKE ? OR description LIKE ? OR waiting_note LIKE ?
                OR fields_json LIKE ? OR meta_json LIKE ?)
         LIMIT 1`,
      )
      .get(pattern, pattern, pattern, pattern, pattern) ||
      db
        .prepare("SELECT 1 FROM item_comments WHERE deleted_at IS NOT NULL AND body LIKE ? LIMIT 1")
        .get(pattern) ||
      db
        .prepare(
          "SELECT 1 FROM pages WHERE deleted_at IS NOT NULL AND (title LIKE ? OR content_md LIKE ?) LIMIT 1",
        )
        .get(pattern, pattern) ||
      db
        .prepare("SELECT 1 FROM page_revisions WHERE title LIKE ? OR content_md LIKE ? LIMIT 1")
        .get(pattern, pattern),
  );
  return !hiddenOnly;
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
