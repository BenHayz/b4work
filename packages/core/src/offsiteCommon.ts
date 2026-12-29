import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, openSync, readSync } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { MAX_FILE_BYTES } from "@b4work/contracts/files";
import { B4WorkError } from "./errors.ts";

/*
 * Zero-external-dependency helpers shared between `@b4work/core` and the isolated
 * `offsiteWorker` child process so the worker boots quickly without loading zod or SQLite
 * unless actually needed.
 */

export const PLAIN_BACKUP_FILE_RE =
  /^b4work-(?:pre-restore-(?:corrupt-)?|before-upgrade-)?\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?\.sqlite$/;

export const ENCRYPTED_BACKUP_FILE_RE =
  /^b4work-(?:pre-restore-(?:corrupt-)?|before-upgrade-)?\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?\.sqlite\.enc$/;

export const BACKUP_FILE_RE =
  /^b4work-(?:pre-restore-(?:corrupt-)?|before-upgrade-)?\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?\.sqlite(?:\.enc)?$/;

export function isEncryptedBackupFilename(filename: string): boolean {
  return ENCRYPTED_BACKUP_FILE_RE.test(filename);
}

export function stripEncryptedBackupSuffix(filename: string): string {
  return filename.endsWith(".enc") ? filename.slice(0, -4) : filename;
}

export const STORED_FILE_NAME_RE = /^[0-9a-f]{32}(?:\.[a-z0-9]{1,10})?$/;

export const IGNORED_OS_METADATA = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

export const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "ascii");

export const OFFSITE_IO_TIMEOUT_MS = 15_000;
export const OFFSITE_STATUS_TIMEOUT_MS = 5_000;
export const OFFSITE_TIMEOUT_MESSAGE =
  "The folder for backup copies didn't respond in time. Check that the disk or cloud drive is connected.";
export const OFFSITE_NOT_ANSWERING_MESSAGE =
  "The folder for backup copies isn't answering right now. Check that the disk or cloud drive is connected.";

export const DEFAULT_COPY_CHUNK_BYTES = 1024 * 1024;
export const MAX_STORED_FILE_BYTES = MAX_FILE_BYTES;

const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}]/u;

export type OffsiteBackupInvalidReason = "empty" | "invalid";
export type OffsiteBackupSource = "local" | "offsite" | "folder";

export interface OffsiteBackupEntry {
  filename: string;
  sizeBytes: number;
  createdAt: string;
  encrypted?: boolean;
  invalidReason?: OffsiteBackupInvalidReason;
  computerName?: string | null;
  source?: OffsiteBackupSource;
  locationKey?: string;
}

/** True when an existing subfolder inside a backup copies directory is safe to scan (1 level deep). */
export function isSafeComputerSubdirName(name: string): boolean {
  if (typeof name !== "string" || name.length === 0 || name.length > 128) return false;
  if (name.startsWith(".")) return false;
  if (name.includes("/") || name.includes("\\") || CONTROL_CHARS_RE.test(name)) return false;
  if (name.toLowerCase() === "files") return false;
  return true;
}

export function isValidBackupFilename(filename: string): boolean {
  return BACKUP_FILE_RE.test(filename);
}

export function locationKeyForBackup(
  source: OffsiteBackupSource,
  filename: string,
  computerName?: string | null,
): string {
  if (source === "local") return `local:${filename}`;
  return computerName ? `${source}:${computerName}/${filename}` : `${source}:${filename}`;
}

/** When a backup was made, from its name: copying or syncing a file changes its own date. */
export function backupTime(filename: string): Date | null {
  const m = /(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})(\d{2})(?:-\d+)?\.sqlite(?:\.enc)?$/.exec(filename);
  if (!m) return null;
  const time = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}`); // Without a zone, so local time
  return Number.isNaN(time.getTime()) ? null : time;
}

export function backupChronologyKey(filename: string): { stamp: string; suffix: number } {
  const m = /(\d{4}-\d{2}-\d{2}-\d{6})(?:-(\d+))?\.sqlite(?:\.enc)?$/.exec(filename);
  return {
    stamp: m?.[1] ?? "",
    suffix: m?.[2] ? Number(m[2]) : 0,
  };
}

export function sortBackupEntries<T extends OffsiteBackupEntry>(
  entries: Array<T & { mtimeMs: number }>,
): T[] {
  return entries
    .sort((a, b) => {
      const ka = backupChronologyKey(a.filename);
      const kb = backupChronologyKey(b.filename);
      if (ka.stamp !== kb.stamp) return ka.stamp > kb.stamp ? -1 : 1;
      if (ka.suffix !== kb.suffix) return kb.suffix - ka.suffix;
      if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
      const ca = a.computerName ?? "";
      const cb = b.computerName ?? "";
      if (ca !== cb) return ca < cb ? -1 : 1;
      return a.filename > b.filename ? -1 : a.filename < b.filename ? 1 : 0;
    })
    .map(({ mtimeMs: _mtimeMs, ...info }) => info as unknown as T);
}

export function hasSqliteMagicHeader(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(16);
    const bytesRead = readSync(fd, buf, 0, 16, 0);
    return bytesRead === 16 && buf.equals(SQLITE_HEADER);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function inspectBackupFileValidity(
  fullPath: string,
  sizeBytes: number,
): OffsiteBackupInvalidReason | undefined {
  if (sizeBytes === 0) return "empty";
  if (sizeBytes < 100 || !hasSqliteMagicHeader(fullPath)) return "invalid";
  return undefined;
}

export function offsiteCollisionCandidates(filename: string, maxAttempts = 100): string[] {
  const candidates = [filename];
  const m =
    /^(b4work-(?:pre-restore-(?:corrupt-)?|before-upgrade-)?\d{4}-\d{2}-\d{2}-\d{6})(?:-(\d+))?(\.sqlite(?:\.enc)?)$/.exec(
      filename,
    );
  if (!m?.[1] || !m[3]) return candidates;
  const stem = m[1];
  const start = m[2] ? Number(m[2]) + 1 : 1;
  const ext = m[3];
  for (let i = start; i < start + maxAttempts; i += 1) {
    candidates.push(`${stem}-${i}${ext}`);
  }
  return candidates;
}

export function idOfBytes(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 32);
}

export async function hashFileChunkedAsync(
  filePath: string,
  options: { chunkBytes?: number; onChunk?: () => void } = {},
): Promise<string> {
  const chunkSize = options.chunkBytes ?? DEFAULT_COPY_CHUNK_BYTES;
  const hash = createHash("sha256");
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, chunkSize, null);
      if (bytesRead === 0) break;
      hash.update(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
      options.onChunk?.();
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

/** Retries transient Windows antivirus/indexer locks right after closing a newly written temp file. */
async function renameAtomicAsync(from: string, to: string): Promise<void> {
  const maxAttempts = process.platform === "win32" ? 6 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (
        attempt === maxAttempts - 1 ||
        (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")
      ) {
        throw err;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 40 * (attempt + 1)));
    }
  }
}

/**
 * Copies a local file atomically into `dstPath` via a `.partial` file in chunks, calling
 * `onChunk` after every written chunk so a slow disk resets the inactivity watchdog instead of
 * timing out on large files.
 */
export async function copyFileChunkedAtomicAsync(
  srcPath: string,
  dstPath: string,
  options: { chunkBytes?: number; onChunk?: () => void } = {},
): Promise<void> {
  const chunkSize = options.chunkBytes ?? DEFAULT_COPY_CHUNK_BYTES;
  const partialPath = `${dstPath}.${randomUUID().slice(0, 8)}.partial`;
  let srcHandle: Awaited<ReturnType<typeof open>> | null = null;
  let dstHandle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    srcHandle = await open(srcPath, "r");
    dstHandle = await open(partialPath, "wx", 0o600);
    const buf = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const { bytesRead } = await srcHandle.read(buf, 0, chunkSize, null);
      if (bytesRead === 0) break;
      let written = 0;
      while (written < bytesRead) {
        const res = await dstHandle.write(buf, written, bytesRead - written);
        written += res.bytesWritten;
      }
      options.onChunk?.();
    }
    await dstHandle.close();
    dstHandle = null;
    await srcHandle.close();
    srcHandle = null;

    try {
      const targetLst = await lstat(dstPath);
      if (targetLst.isSymbolicLink() || !targetLst.isFile()) {
        throw new B4WorkError(
          "VALIDATION",
          "Refusing to overwrite symlink or non-file in off-site folder",
        );
      }
    } catch (err) {
      if (err instanceof B4WorkError) throw err;
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    await renameAtomicAsync(partialPath, dstPath);
  } finally {
    if (dstHandle) {
      try {
        await dstHandle.close();
      } catch {
        // Ignore close errors during cleanup
      }
    }
    if (srcHandle) {
      try {
        await srcHandle.close();
      } catch {
        // Ignore close errors during cleanup
      }
    }
    try {
      await rm(partialPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}

/**
 * Writes an in-memory buffer atomically into `dstPath` via a `.part` file in chunks, calling
 * `onChunk` after every written chunk so progress-based inactivity timers stay fresh on slow disks.
 */
export async function writeBufferChunkedAtomicAsync(
  dstPath: string,
  content: Uint8Array,
  options: { chunkBytes?: number; onChunk?: () => void; signal?: AbortSignal } = {},
): Promise<void> {
  const chunkSize = options.chunkBytes ?? DEFAULT_COPY_CHUNK_BYTES;
  const partPath = `${dstPath}.${randomUUID()}.part`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(partPath, "wx", 0o600);
    let offset = 0;
    while (offset < content.byteLength) {
      if (options.signal?.aborted) {
        throw new Error("Copy canceled");
      }
      const end = Math.min(offset + chunkSize, content.byteLength);
      let written = 0;
      const sliceLen = end - offset;
      while (written < sliceLen) {
        const res = await handle.write(content, offset + written, sliceLen - written);
        written += res.bytesWritten;
      }
      offset = end;
      options.onChunk?.();
    }
    await handle.close();
    handle = null;

    try {
      const targetLst = await lstat(dstPath);
      if (targetLst.isSymbolicLink() || !targetLst.isFile()) {
        throw new B4WorkError(
          "VALIDATION",
          "Refusing to overwrite symlink or non-file in destination folder",
        );
      }
    } catch (err) {
      if (err instanceof B4WorkError) throw err;
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    await renameAtomicAsync(partPath, dstPath);
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close errors during cleanup
      }
    }
    try {
      await rm(partPath, { force: true });
    } catch {
      // Ignore cleanup errors on read-only/disconnected folders
    }
  }
}

/**
 * Verifies with `lstat` BEFORE (and optionally AFTER `mkdir`) that a `files/` directory is a real
 * directory and NEVER a symbolic link or regular file.
 */
export async function ensureSafeFilesDirAsync(
  filesDir: string,
  options: { create?: boolean; mode?: number; recursive?: boolean } = {},
): Promise<void> {
  const create = options.create ?? false;
  const recursive = options.recursive ?? true;
  const mode = options.mode ?? 0o700;

  let exists = false;
  try {
    const lst = await lstat(filesDir);
    exists = true;
    if (lst.isSymbolicLink()) {
      throw new B4WorkError("VALIDATION", "Refusing to use symbolic link for files folder");
    }
    if (!lst.isDirectory()) {
      throw new B4WorkError("VALIDATION", "Refusing to use non-directory for files folder");
    }
  } catch (err) {
    if (err instanceof B4WorkError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  if (exists || !create) return;

  await mkdir(filesDir, { recursive, mode });
  const afterLst = await lstat(filesDir);
  if (afterLst.isSymbolicLink()) {
    throw new B4WorkError("VALIDATION", "Refusing to use symbolic link for files folder");
  }
  if (!afterLst.isDirectory()) {
    throw new B4WorkError("VALIDATION", "Refusing to use non-directory for files folder");
  }
}

/**
 * Reads a regular non-symlink file using `O_NOFOLLOW | O_NONBLOCK` + `fstat`, enforcing a strict
 * upper bound (`maxBytes`, defaulting to `MAX_FILE_BYTES`) before and during reading.
 */
export async function readRegularFileBoundedAsync(
  filePath: string,
  maxBytes = MAX_FILE_BYTES,
): Promise<Buffer> {
  const lst = await lstat(filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new B4WorkError("VALIDATION", "Refusing to read symbolic link or non-regular file");
  }
  if (lst.size > maxBytes) {
    throw new B4WorkError("PAYLOAD_TOO_LARGE", "File exceeds maximum allowed size");
  }

  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const handle = await open(filePath, flags);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new B4WorkError("VALIDATION", "Refusing to read non-regular file");
    }
    if (st.size > maxBytes) {
      throw new B4WorkError("PAYLOAD_TOO_LARGE", "File exceeds maximum allowed size");
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(DEFAULT_COPY_CHUNK_BYTES, Math.max(4096, st.size || 4096));
    while (true) {
      const buf = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await handle.read(buf, 0, chunkSize, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new B4WorkError("PAYLOAD_TOO_LARGE", "File exceeds maximum allowed size");
      }
      chunks.push(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
    }
    return chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}
