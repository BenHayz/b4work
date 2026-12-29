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
  type Stats,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { B4WorkError, isB4WorkError } from "./errors.ts";

/*
 * Safe ways to validate, read and write in a folder that other programs use too, such as the
 * Markdown folder and the folder for backup copies: never outside of it, never through a symbolic
 * link, never silently creating missing parent disks or cloud drives, and always translating OS
 * filesystem failures into plain-language messages.
 */

export const MAX_MIRROR_FILE_BYTES = 2 * 1024 * 1024;

export const DIR_READ_MODE =
  process.platform === "win32" ? fsConstants.R_OK : fsConstants.R_OK | fsConstants.X_OK;

export const DIR_READ_WRITE_MODE =
  process.platform === "win32"
    ? fsConstants.R_OK | fsConstants.W_OK
    : fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK;

const BLOCKED_ROOTS_LOWER = [
  "/",
  "/users",
  "/home",
  "/volumes",
  "/etc",
  "/private/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/boot",
  "/root",
  "/system",
  "/library",
  "/applications",
  "/var/db",
  "/var/root",
  "/var/run",
  "/private/var/db",
  "/private/var/root",
  "/private/var/run",
  "/dev",
  "/proc",
  "/sys",
  "c:/users",
  "c:/windows",
  "c:/program files",
  "c:/program files (x86)",
  "c:/programdata",
] as const;

const EXACT_ONLY_BLOCKED_ROOTS_LOWER = new Set(["/", "/users", "/home", "/volumes", "c:/users"]);

const BLOCKED_HOME_SUBDIRS_LOWER = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".config/gh",
  ".config/gcloud",
  ".azure",
  ".password-store",
] as const;

export type UserFolderPurpose = "mirror" | "backup-copy";

export interface ResolveSafeFolderOptions {
  /** B4Work's database path (`core.dbPath`); refuses B4Work's own data folder when set. */
  dbPath?: string;
  /** Override home directory (defaults to `os.homedir()`). */
  homeDir?: string;
  /** Allow relative paths resolved against `process.cwd()` (CLI only). Defaults to `false`. */
  allowRelative?: boolean;
}

export interface ValidatedFolderResult {
  dir: string;
  exists: boolean;
}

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
    missingSegments.unshift(cursor.slice(parent.length).replace(/^[/\\]+/, ""));
    cursor = parent;
  }
  let realBase = cursor;
  if (existsSync(cursor)) {
    try {
      realBase = realpathSync(cursor);
    } catch {
      realBase = cursor;
    }
  }
  return missingSegments.length > 0 ? join(realBase, ...missingSegments) : realBase;
}

function normalizePathForCompare(p: string): string {
  const slashNorm = p.replaceAll("\\", "/").replace(/\/+$/, "");
  return (slashNorm || "/").toLowerCase();
}

export function isBlockedSystemDir(absPath: string): boolean {
  const norm = normalizePathForCompare(absPath);
  if (norm === "/" || /^[a-z]:$/.test(norm)) return true;
  for (const blocked of BLOCKED_ROOTS_LOWER) {
    if (
      norm === blocked ||
      (!EXACT_ONLY_BLOCKED_ROOTS_LOWER.has(blocked) && norm.startsWith(`${blocked}/`))
    ) {
      return true;
    }
  }
  return false;
}

export function isBlockedHomeDir(realAbs: string, realHome: string): boolean {
  const targetNorm = normalizePathForCompare(realAbs);
  const homeNorm = normalizePathForCompare(realHome);
  const homePrefix = homeNorm === "/" ? "" : homeNorm;
  for (const sub of BLOCKED_HOME_SUBDIRS_LOWER) {
    const blocked = `${homePrefix}/${sub}`;
    if (targetNorm === blocked || targetNorm.startsWith(`${blocked}/`)) {
      return true;
    }
  }
  return false;
}

function expandHomePrefix(trimmed: string, baseHome: string): string {
  if (trimmed === "~") return baseHome;
  if (trimmed.startsWith("~/") || trimmed.startsWith(`~${sep}`)) {
    return join(baseHome, trimmed.slice(2));
  }
  return trimmed;
}

function inspectLstat(
  targetPath: string,
):
  | { kind: "ok"; stat: Stats }
  | { kind: "missing" }
  | { kind: "denied" }
  | { kind: "error"; err: unknown } {
  try {
    return { kind: "ok", stat: lstatSync(targetPath) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (code === "EACCES" || code === "EPERM") return { kind: "denied" };
    return { kind: "error", err };
  }
}

export function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function isReadableDirectoryAccess(dirPath: string): boolean {
  try {
    accessSync(dirPath, DIR_READ_MODE);
    return true;
  } catch {
    return false;
  }
}

export function isReadableWritableDirectory(dirPath: string): boolean {
  try {
    accessSync(dirPath, DIR_READ_WRITE_MODE);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks that if `targetDir` lives under `~/Library/CloudStorage/<mount>/...`
 * or `~/Library/Mobile Documents/com~apple~CloudDocs/...`, the cloud mount root
 * actually exists — so B4Work never creates a fake local folder while a cloud drive
 * is unmounted.
 */
export function ensureCloudMountRootExists(targetDir: string, home: string): void {
  const realHome = resolveRealPathWithUncreatedSuffix(resolve(home));
  const cloudStorageRoot = resolve(join(realHome, "Library", "CloudStorage"));
  const prefix = `${cloudStorageRoot}${sep}`;
  if (targetDir.startsWith(prefix)) {
    const rest = targetDir.slice(prefix.length);
    const mountName = rest.split(sep)[0];
    if (!mountName || !isExistingDirectory(join(cloudStorageRoot, mountName))) {
      throw new B4WorkError(
        "VALIDATION",
        "Cloud storage drive is not mounted; open the cloud drive app and retry",
      );
    }
  }
  const icloudRoot = resolve(join(realHome, "Library", "Mobile Documents", "com~apple~CloudDocs"));
  if (targetDir === icloudRoot || targetDir.startsWith(`${icloudRoot}${sep}`)) {
    if (!isExistingDirectory(icloudRoot)) {
      throw new B4WorkError(
        "VALIDATION",
        "iCloud Drive is not available on this Mac; enable iCloud Drive and retry",
      );
    }
  }
}

/**
 * Translates an OS filesystem error (`EACCES`, `EPERM`, `EROFS`, `ENOSPC`, `ENOENT`, etc.)
 * into a plain-language sentence naming the folder, or returns `null` if `err` is not a
 * recognized OS filesystem error.
 */
export function describeFolderFsError(
  err: unknown,
  folderPath: string,
  action: "read" | "write" | "create",
): string | null {
  if (!err || typeof err !== "object") return null;
  const code =
    typeof (err as NodeJS.ErrnoException).code === "string"
      ? ((err as NodeJS.ErrnoException).code as string)
      : "";
  if (!code) return null;

  const verb =
    action === "read"
      ? `Couldn't read ${folderPath}`
      : action === "create"
        ? `Couldn't create ${folderPath}`
        : `Couldn't write to ${folderPath}`;

  switch (code) {
    case "EACCES":
    case "EPERM":
      return `${verb} (permission denied). Check its permissions, or choose another folder.`;
    case "EROFS":
      return `${verb} (the disk or folder is read-only). Choose another folder.`;
    case "ENOSPC":
    case "EDQUOT":
      return `${verb} (no space left on the disk). Free up space, or choose another folder.`;
    case "ENOENT":
    case "ENOTDIR":
      return `${verb} (the folder is missing or the disk was disconnected). Check that the disk or cloud drive is connected.`;
    case "EIO":
      return `${verb} (disk error). Check that the disk or cloud drive is connected.`;
    case "EBUSY":
      return `${verb} (another program is using a file there). Try again in a moment.`;
    case "EMFILE":
    case "ENFILE":
      return `${verb} (too many files are open). Try again in a moment.`;
    case "ENAMETOOLONG":
      return `${verb} (a file path is too long). Choose a shorter folder path.`;
    case "ELOOP":
      return `${verb} (too many folder links). Choose the real folder instead.`;
    default:
      return null;
  }
}

/** Converts an OS filesystem error into a plain-language `B4WorkError` (preserving existing `B4WorkError`s). */
export function translateFolderFsError(
  err: unknown,
  folderPath: string,
  action: "read" | "write" | "create",
): B4WorkError {
  if (isB4WorkError(err)) return err;
  const message = describeFolderFsError(err, folderPath, action);
  if (message) {
    return new B4WorkError("STORAGE_ERROR", message);
  }
  const verb =
    action === "read"
      ? `Couldn't read ${folderPath}`
      : action === "create"
        ? `Couldn't create ${folderPath}`
        : `Couldn't write to ${folderPath}`;
  return new B4WorkError("STORAGE_ERROR", `${verb}. Check the folder and try again.`);
}

export function wrapFolderFsError<T>(
  folderPath: string,
  action: "read" | "write" | "create",
  fn: () => T,
): T {
  try {
    return fn();
  } catch (err) {
    throw translateFolderFsError(err, folderPath, action);
  }
}

function resolveSafeUserFolderDir(
  rawDir: string,
  options: ResolveSafeFolderOptions & { purpose: UserFolderPurpose },
): string {
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new B4WorkError("VALIDATION", "Enter a full path to a folder.");
  }

  const baseHome = resolve(options.homeDir ?? homedir());
  const expanded = expandHomePrefix(trimmed, baseHome);

  if (!options.allowRelative && !isAbsolute(expanded)) {
    throw new B4WorkError("VALIDATION", "Use a full path to the folder, starting with / or ~.");
  }

  const abs = resolve(expanded);

  const absCheck = inspectLstat(abs);
  if (absCheck.kind === "ok") {
    if (absCheck.stat.isSymbolicLink()) {
      throw new B4WorkError(
        "VALIDATION",
        "That folder is a link to another folder. Choose the real folder instead.",
      );
    }
    if (!absCheck.stat.isDirectory()) {
      throw new B4WorkError("VALIDATION", "That is a file, not a folder.");
    }
  }

  const realAbs = resolveRealPathWithUncreatedSuffix(abs);
  const realCheck = realAbs === abs ? absCheck : inspectLstat(realAbs);
  if (realCheck.kind === "ok") {
    if (realCheck.stat.isSymbolicLink()) {
      throw new B4WorkError(
        "VALIDATION",
        "That folder is a link to another folder. Choose the real folder instead.",
      );
    }
    if (!realCheck.stat.isDirectory()) {
      throw new B4WorkError("VALIDATION", "That is a file, not a folder.");
    }
  }

  const realHome = resolveRealPathWithUncreatedSuffix(baseHome);
  const realAbsNorm = normalizePathForCompare(realAbs);
  const realHomeNorm = normalizePathForCompare(realHome);

  if (realAbsNorm === realHomeNorm) {
    throw new B4WorkError("VALIDATION", "Choose a subfolder instead of your whole home folder.");
  }

  if (isBlockedSystemDir(realAbs)) {
    throw new B4WorkError(
      "VALIDATION",
      options.purpose === "backup-copy"
        ? "B4Work can't copy backups into that system folder."
        : "B4Work can't use that system folder.",
    );
  }

  if (isBlockedHomeDir(realAbs, realHome)) {
    throw new B4WorkError(
      "VALIDATION",
      options.purpose === "backup-copy"
        ? "B4Work can't copy backups into that private folder."
        : "B4Work can't use that private folder.",
    );
  }

  if (options.dbPath && options.dbPath !== ":memory:") {
    const dbDir = resolveRealPathWithUncreatedSuffix(dirname(resolve(options.dbPath)));
    const dbDirNorm = normalizePathForCompare(dbDir);
    if (realAbsNorm === dbDirNorm || realAbsNorm.startsWith(`${dbDirNorm}/`)) {
      throw new B4WorkError("VALIDATION", "Choose a folder outside B4Work's own data folder.");
    }
  }

  return realAbs;
}

export function resolveSafeMirrorDir(
  rawDir: string,
  options: ResolveSafeFolderOptions = {},
): string {
  return resolveSafeUserFolderDir(rawDir, { ...options, purpose: "mirror" });
}

export function resolveSafeBackupCopyDir(
  rawDir: string,
  dbPath?: string,
  options: { homeDir?: string } = {},
): string {
  return resolveSafeUserFolderDir(rawDir, {
    dbPath,
    homeDir: options.homeDir,
    allowRelative: false,
    purpose: "backup-copy",
  });
}

/**
 * Validates a writable user folder (Markdown folder export/preview or off-site backup setup)
 * without creating anything: refuses relative paths (unless allowed for CLI), symlinks, files,
 * home root, system folders, B4Work's own data folder, missing parent directories, unmounted
 * cloud roots, unwritable existing folders, and unwritable parent directories for new folders.
 */
export function validateWritableUserFolderDir(
  rawDir: string,
  options: ResolveSafeFolderOptions & { purpose: UserFolderPurpose },
): ValidatedFolderResult {
  const safeDir = resolveSafeUserFolderDir(rawDir, options);
  const home = resolve(options.homeDir ?? homedir());

  const target = inspectLstat(safeDir);
  if (target.kind === "ok") {
    if (target.stat.isSymbolicLink()) {
      throw new B4WorkError(
        "VALIDATION",
        "That folder is a link to another folder. Choose the real folder instead.",
      );
    }
    if (!target.stat.isDirectory()) {
      throw new B4WorkError("VALIDATION", "That is a file, not a folder.");
    }
    ensureCloudMountRootExists(safeDir, home);
    if (!isReadableWritableDirectory(safeDir)) {
      throw new B4WorkError(
        "VALIDATION",
        "B4Work can't write to that folder. Check its permissions, or choose another folder.",
      );
    }
    return { dir: safeDir, exists: true };
  }

  if (target.kind === "denied") {
    throw new B4WorkError(
      "VALIDATION",
      "B4Work can't write to that folder. Check its permissions, or choose another folder.",
    );
  }

  if (target.kind === "error") {
    throw translateFolderFsError(target.err, safeDir, "write");
  }

  // Target folder does not exist yet: check immediate parent (only the final leaf folder may be created).
  const parentDir = dirname(safeDir);
  let parentStat: ReturnType<typeof statSync>;
  try {
    parentStat = statSync(parentDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") {
      throw new B4WorkError(
        "VALIDATION",
        "B4Work can't create a folder there. Check its permissions, or choose another folder.",
      );
    }
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new B4WorkError(
        "VALIDATION",
        "The folder above this one doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
      );
    }
    throw translateFolderFsError(err, safeDir, "create");
  }

  if (!parentStat.isDirectory()) {
    throw new B4WorkError(
      "VALIDATION",
      "The folder above this one doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
    );
  }

  // Refuse creating an ordinary local folder where a macOS cloud mount root belongs (e.g. ~/Library/CloudStorage/NoDrive).
  ensureCloudMountRootExists(safeDir, home);

  if (!isReadableWritableDirectory(parentDir)) {
    throw new B4WorkError(
      "VALIDATION",
      "B4Work can't create a folder there. Check its permissions, or choose another folder.",
    );
  }

  return { dir: safeDir, exists: false };
}

export function validateMirrorExportDir(
  rawDir: string,
  options: ResolveSafeFolderOptions = {},
): ValidatedFolderResult {
  return validateWritableUserFolderDir(rawDir, { ...options, purpose: "mirror" });
}

/**
 * Validates a Markdown folder for importing changes (and its preview).
 * The folder must already exist, pass all path-safety rules, and be readable & writable
 * (so importing can stamp updated frontmatter versions and `.b4work-mirror.json` cleanly).
 */
export function validateMirrorImportDir(
  rawDir: string,
  options: ResolveSafeFolderOptions = {},
): string {
  const safeDir = resolveSafeMirrorDir(rawDir, options);
  const target = inspectLstat(safeDir);

  if (target.kind === "missing") {
    throw new B4WorkError(
      "VALIDATION",
      "That folder doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
    );
  }
  if (target.kind === "denied") {
    throw new B4WorkError(
      "VALIDATION",
      "B4Work can't read that folder. Check its permissions, or choose another folder.",
    );
  }
  if (target.kind === "error") {
    throw translateFolderFsError(target.err, safeDir, "read");
  }

  if (target.stat.isSymbolicLink()) {
    throw new B4WorkError(
      "VALIDATION",
      "That folder is a link to another folder. Choose the real folder instead.",
    );
  }
  if (!target.stat.isDirectory()) {
    throw new B4WorkError("VALIDATION", "That is a file, not a folder.");
  }

  if (!isReadableDirectoryAccess(safeDir)) {
    throw new B4WorkError(
      "VALIDATION",
      "B4Work can't read that folder. Check its permissions, or choose another folder.",
    );
  }

  if (!isReadableWritableDirectory(safeDir)) {
    throw new B4WorkError(
      "VALIDATION",
      "B4Work can't write to that folder. Check its permissions, or choose another folder.",
    );
  }

  return safeDir;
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

  const baseHome = resolve(homeDir ?? homedir());
  const expanded = expandHomePrefix(trimmed, baseHome);

  if (!isAbsolute(expanded)) {
    throw new B4WorkError("VALIDATION", "Use a full path to the folder, starting with / or ~.");
  }

  const abs = resolve(expanded);
  const check = inspectLstat(abs);
  if (check.kind === "missing") {
    throw new B4WorkError(
      "VALIDATION",
      "That folder doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
    );
  }
  if (check.kind === "denied") {
    throw new B4WorkError("VALIDATION", "B4Work can't read that folder. Check its permissions.");
  }
  if (check.kind === "error") {
    throw translateFolderFsError(check.err, abs, "read");
  }

  if (check.stat.isSymbolicLink()) {
    throw new B4WorkError(
      "VALIDATION",
      "That folder is a link to another folder. Choose the real folder instead.",
    );
  }
  if (!check.stat.isDirectory()) {
    throw new B4WorkError("VALIDATION", "That is a file, not a folder.");
  }

  const realAbs = wrapFolderFsError(abs, "read", () => realpathSync(abs));
  const realHome = resolveRealPathWithUncreatedSuffix(baseHome);
  if (isBlockedSystemDir(realAbs)) {
    throw new B4WorkError("VALIDATION", "B4Work can't read backups from that system folder.");
  }
  if (isBlockedHomeDir(realAbs, realHome)) {
    throw new B4WorkError("VALIDATION", "B4Work can't read backups from that private folder.");
  }

  if (!isReadableDirectoryAccess(realAbs)) {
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

/** Reject any symbolic link anywhere along the path from `root` to `targetPath` (including dangling links). */
export function assertNoSymlinkSegments(root: string, targetPath: string): void {
  const rootStat = lstatSync(root, { throwIfNoEntry: false });
  if (rootStat?.isSymbolicLink()) {
    throw new B4WorkError("VALIDATION", "Mirror root cannot be a symbolic link");
  }
  const rel = relative(root, targetPath);
  if (rel.startsWith("..") || rel === "") {
    return;
  }
  const segments = rel.split(sep).filter(Boolean);
  let cursor = root;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    const st = lstatSync(cursor, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new B4WorkError(
        "VALIDATION",
        `Refusing to follow symbolic link inside vault: ${relative(root, cursor)}`,
      );
    }
    if (!st.isDirectory()) break;
  }
}

/** Atomic, symlink-proof file write using `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` + rename. */
export function writeMirrorFileAtomic(root: string, relPath: string, content: string): void {
  const fullPath = assertInsideRoot(root, join(root, relPath));
  assertNoSymlinkSegments(root, fullPath);

  const parentDir = dirname(fullPath);
  wrapFolderFsError(root, "write", () => {
    mkdirSync(parentDir, { recursive: true });
  });
  assertNoSymlinkSegments(root, fullPath);

  const tmpName = `.b4work-tmp-${randomUUID()}`;
  const tmpPath = assertInsideRoot(root, join(parentDir, tmpName));
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);

  let fd: number;
  try {
    fd = openSync(tmpPath, flags, 0o600);
  } catch (err) {
    throw translateFolderFsError(err, root, "write");
  }

  try {
    writeFileSync(fd, content, "utf8");
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw translateFolderFsError(err, root, "write");
  }

  try {
    closeSync(fd);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw translateFolderFsError(err, root, "write");
  }

  try {
    // Re-check target right before rename so no symlink (including dangling) can redirect overwrite
    const targetStat = lstatSync(fullPath, { throwIfNoEntry: false });
    if (targetStat?.isSymbolicLink()) {
      throw new B4WorkError("VALIDATION", `Target path is a symbolic link: ${relPath}`);
    }
    renameSync(tmpPath, fullPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    if (isB4WorkError(err)) throw err;
    throw translateFolderFsError(err, root, "write");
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
  let fd: number;
  try {
    fd = openSync(checked, flags);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") {
      throw new B4WorkError(
        "VALIDATION",
        `Refusing to follow symbolic link inside vault: ${relative(root, checked)}`,
      );
    }
    throw translateFolderFsError(err, root, "read");
  }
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
  } catch (err) {
    if (isB4WorkError(err)) throw err;
    throw translateFolderFsError(err, root, "read");
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
  }
}
