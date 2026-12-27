import { randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { B4WorkError } from "./errors.ts";

/*
 * Safe ways to read and write in a folder that other programs use too, such as the Markdown folder:
 * never outside of it, and never through a symbolic link.
 */

export const MAX_MIRROR_FILE_BYTES = 2 * 1024 * 1024;

const BLOCKED_ROOTS_LOWER = [
  "/",
  "/users",
  "/home",
  "/etc",
  "/private/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/system",
  "/library",
  "/var/db",
  "/var/root",
  "/var/run",
  "/private/var/db",
  "/private/var/root",
  "/private/var/run",
  "/dev",
  "/proc",
  "/sys",
];

/**
 * Resolve nearest existing ancestor via `realpathSync` so symlinked roots (e.g. `/tmp/link -> /etc`)
 * and macOS case-insensitive paths (`/ETC/foo`, `/System/...`) can NEVER bypass the blocklist.
 */
function resolveRealPathWithUncreatedSuffix(absPath: string): string {
  const missingSegments: string[] = [];
  let cursor = absPath;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(cursor.slice(parent.length).replace(/^\/+/, ""));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return missingSegments.length > 0 ? join(realBase, ...missingSegments) : realBase;
}

export function resolveSafeMirrorDir(rawDir: string): string {
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new B4WorkError("VALIDATION", "Mirror directory path is required");
  }

  const expanded =
    trimmed === "~"
      ? homedir()
      : trimmed.startsWith("~/") || trimmed.startsWith(`~${sep}`)
        ? join(homedir(), trimmed.slice(2))
        : trimmed;

  const abs = resolve(expanded);

  // Refuse if the target directory itself is a symlink
  if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) {
    throw new B4WorkError("VALIDATION", "Refusing to mirror through a symbolic link root");
  }

  const realAbs = resolveRealPathWithUncreatedSuffix(abs);
  const realAbsLower = realAbs.toLowerCase();
  const realHomeLower = resolveRealPathWithUncreatedSuffix(resolve(homedir())).toLowerCase();

  if (realAbsLower === realHomeLower) {
    throw new B4WorkError(
      "VALIDATION",
      "Choose a dedicated subfolder (e.g. ~/Documents/B4Work-Vault) instead of your home root",
    );
  }

  for (const blocked of BLOCKED_ROOTS_LOWER) {
    if (
      realAbsLower === blocked ||
      (blocked !== "/" &&
        blocked !== "/users" &&
        blocked !== "/home" &&
        realAbsLower.startsWith(`${blocked}${sep}`))
    ) {
      throw new B4WorkError("VALIDATION", `Refusing to mirror into system directory: ${realAbs}`);
    }
  }

  return realAbs;
}

function isBlockedSystemDir(realAbsLower: string): boolean {
  for (const blocked of BLOCKED_ROOTS_LOWER) {
    if (
      realAbsLower === blocked ||
      (blocked !== "/" &&
        blocked !== "/users" &&
        blocked !== "/home" &&
        realAbsLower.startsWith(`${blocked}${sep}`))
    ) {
      return true;
    }
  }
  return false;
}

export function resolveSafeBackupCopyDir(rawDir: string, dbPath?: string): string {
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new B4WorkError("VALIDATION", "Enter a full path to a folder.");
  }

  const expanded =
    trimmed === "~"
      ? homedir()
      : trimmed.startsWith("~/") || trimmed.startsWith(`~${sep}`)
        ? join(homedir(), trimmed.slice(2))
        : trimmed;

  if (!isAbsolute(expanded)) {
    throw new B4WorkError("VALIDATION", "Use a full path to the folder, starting with / or ~.");
  }

  const abs = resolve(expanded);

  if (existsSync(abs)) {
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink()) {
      throw new B4WorkError(
        "VALIDATION",
        "That folder is a link to another folder. Choose the real folder instead.",
      );
    }
    if (!lst.isDirectory()) {
      throw new B4WorkError("VALIDATION", "That is a file, not a folder.");
    }
  }

  const realAbs = resolveRealPathWithUncreatedSuffix(abs);
  if (existsSync(realAbs)) {
    const lst = lstatSync(realAbs);
    if (lst.isSymbolicLink()) {
      throw new B4WorkError(
        "VALIDATION",
        "That folder is a link to another folder. Choose the real folder instead.",
      );
    }
    if (!lst.isDirectory()) {
      throw new B4WorkError("VALIDATION", "That is a file, not a folder.");
    }
  }

  const realAbsLower = realAbs.toLowerCase();
  const realHomeLower = resolveRealPathWithUncreatedSuffix(resolve(homedir())).toLowerCase();

  if (realAbsLower === realHomeLower) {
    throw new B4WorkError("VALIDATION", "Choose a subfolder instead of your whole home folder.");
  }

  if (isBlockedSystemDir(realAbsLower)) {
    throw new B4WorkError("VALIDATION", "B4Work can't copy backups into that system folder.");
  }

  if (dbPath && dbPath !== ":memory:") {
    const dbDir = resolveRealPathWithUncreatedSuffix(dirname(resolve(dbPath)));
    const dbDirLower = dbDir.toLowerCase();
    if (realAbsLower === dbDirLower || realAbsLower.startsWith(`${dbDirLower}${sep}`)) {
      throw new B4WorkError("VALIDATION", "Choose a folder outside B4Work's own data folder.");
    }
  }
  return realAbs;
}

/**
 * Validates a folder path for read-only backup browsing ("Find backups in a folder…").
 * Never creates folders and never requires write access (so read-only USB sticks work too).
 */
export function resolveSafeBackupBrowseDir(rawDir: string, homeDir?: string): string {
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new B4WorkError("VALIDATION", "Enter a full path to a folder.");
  }

  const baseHome = homeDir ?? homedir();
  const expanded =
    trimmed === "~"
      ? baseHome
      : trimmed.startsWith("~/") || trimmed.startsWith(`~${sep}`)
        ? join(baseHome, trimmed.slice(2))
        : trimmed;

  if (!isAbsolute(expanded)) {
    throw new B4WorkError("VALIDATION", "Use a full path to the folder, starting with / or ~.");
  }

  const abs = resolve(expanded);
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new B4WorkError(
        "VALIDATION",
        "That folder doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
      );
    }
    throw err;
  }

  if (lst.isSymbolicLink()) {
    throw new B4WorkError(
      "VALIDATION",
      "That folder is a link to another folder. Choose the real folder instead.",
    );
  }
  if (!lst.isDirectory()) {
    throw new B4WorkError("VALIDATION", "That is a file, not a folder.");
  }

  const realAbs = realpathSync(abs);
  const realAbsLower = realAbs.toLowerCase();
  if (isBlockedSystemDir(realAbsLower)) {
    throw new B4WorkError("VALIDATION", "B4Work can't read backups from that system folder.");
  }

  try {
    accessSync(realAbs, fsConstants.R_OK);
  } catch {
    throw new B4WorkError("VALIDATION", "B4Work can't read that folder. Check its permissions.");
  }

  return realAbs;
}

export function assertInsideRoot(root: string, candidate: string): string {
  const abs = resolve(candidate);
  if (abs !== root && !abs.startsWith(`${root}${sep}`)) {
    throw new B4WorkError("VALIDATION", "Resolved mirror path escapes target vault directory");
  }
  return abs;
}

/** Reject any symbolic link anywhere along the path from `root` to `targetPath`. */
export function assertNoSymlinkSegments(root: string, targetPath: string): void {
  const rel = relative(root, targetPath);
  if (rel.startsWith("..") || rel === "") {
    if (existsSync(root) && lstatSync(root).isSymbolicLink()) {
      throw new B4WorkError("VALIDATION", "Mirror root cannot be a symbolic link");
    }
    return;
  }
  const segments = rel.split(sep).filter(Boolean);
  let cursor = root;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    if (existsSync(cursor)) {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw new B4WorkError(
          "VALIDATION",
          `Refusing to follow symbolic link inside vault: ${relative(root, cursor)}`,
        );
      }
    }
  }
}

/** Atomic, symlink-proof file write using `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` + rename. */
export function writeMirrorFileAtomic(root: string, relPath: string, content: string): void {
  const fullPath = assertInsideRoot(root, join(root, relPath));
  assertNoSymlinkSegments(root, fullPath);

  const parentDir = dirname(fullPath);
  mkdirSync(parentDir, { recursive: true });
  assertNoSymlinkSegments(root, fullPath);

  const tmpName = `.b4work-tmp-${randomUUID()}`;
  const tmpPath = assertInsideRoot(root, join(parentDir, tmpName));
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);

  const fd = openSync(tmpPath, flags, 0o600);
  try {
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }

  try {
    // Re-check target right before rename so no symlink race can redirect overwrite
    if (existsSync(fullPath) && lstatSync(fullPath).isSymbolicLink()) {
      throw new B4WorkError("VALIDATION", `Target path is a symbolic link: ${relPath}`);
    }
    renameSync(tmpPath, fullPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Symlink-proof, size-capped, NUL-byte-safe file read using `O_RDONLY | O_NOFOLLOW` + `fstatSync`.
 * Prevents symlink TOCTOU escapes, FIFO/device hangs, and binary garbage injection into SQLite.
 */
export function readMirrorFileSafe(
  root: string,
  fullPath: string,
  maxBytes = MAX_MIRROR_FILE_BYTES,
): string {
  const checked = assertInsideRoot(root, fullPath);
  assertNoSymlinkSegments(root, checked);
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(checked, flags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new B4WorkError(
        "VALIDATION",
        `Mirror entry is not a regular file: ${relative(root, checked)}`,
      );
    }
    if (st.size > maxBytes) {
      throw new B4WorkError(
        "VALIDATION",
        `Mirror file exceeds ${Math.round(maxBytes / 1024)} KiB limit: ${relative(root, checked)}`,
      );
    }
    const buf = readFileSync(fd);
    if (buf.includes(0)) {
      throw new B4WorkError(
        "VALIDATION",
        `Refusing binary/NUL-byte content in vault file: ${relative(root, checked)}`,
      );
    }
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}
