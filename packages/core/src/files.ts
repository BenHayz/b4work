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
import { lstat, mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type AddedFile, fileEnding, MAX_FILE_BYTES, readFileAddress } from "@b4work/contracts";
import type { B4WorkCore } from "./b4work.ts";
import { B4WorkError } from "./errors.ts";
import { describeFolderFsError, translateFolderFsError } from "./mirrorPaths.ts";
import { STORED_FILE_NAME_RE, writeBufferChunkedAtomicAsync } from "./offsiteCommon.ts";

/*
 * Pictures and other files that are part of a text, in a folder beside the database. Each one is
 * named after its content. So a file never changes, adding it twice keeps it once, and whoever goes
 * back to an older text or backup finds the files that belong to it.
 */

const STORED_NAME_RE = STORED_FILE_NAME_RE;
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

/** The names and sizes of all files in a local folder. */
export function listFilesWithSizes(dir: string): Array<{ filename: string; sizeBytes: number }> {
  if (!existsSync(dir)) return [];
  const files: Array<{ filename: string; sizeBytes: number }> = [];
  for (const name of readdirSync(dir)) {
    if (!STORED_NAME_RE.test(name)) continue;
    const lst = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (lst && !lst.isSymbolicLink() && lst.isFile()) {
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
}

export interface CopiedFiles {
  copied: number;
  failed: Array<{ filename: string; error: string }>;
}

/**
 * Copies the files that another folder doesn't have yet.
 * Checks each known filename with `lstat` instead of listing `to` with `readdir`, so cloud drives
 * where directory listing stalls still work reliably and truncated copies are replaced atomically.
 */
export async function copyNewFiles(
  from: string,
  to: string,
  options: CopyNewFilesOptions = {},
): Promise<CopiedFiles> {
  const localFiles = listFilesWithSizes(from);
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

      const content = await readFile(join(from, name));
      if (!name.startsWith(idOf(content))) throw new Error("The file is damaged");
      if (!ensuredDir) {
        await mkdir(to, { recursive: true, mode: 0o700 });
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
