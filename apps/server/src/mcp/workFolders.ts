import { realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { usualDataDir } from "../paths.ts";

export interface WorkFolderOptions {
  /** B4Work's configured data directory (e.g. `dirname(dbPath)`), always denied to agents. */
  dataDir?: string | null;
  /** B4Work's stored attachments directory (`files/`), always denied to agents. */
  filesDir?: string | null;
}

/** Temporary directory prefixes created by B4Work for backup verification, restores, and updates. */
const B4WORK_TEMP_DIR_PREFIXES = [
  "b4work-verify-",
  "b4work-restore-",
  ".b4work-restore-",
  "b4work-gh-dl-",
  "b4work-doctor-",
  "b4work-dryrun-",
  "b4work-cli-update-",
] as const;

/** Sensitive credential and secret locations inside the user's home folder. */
const SENSITIVE_HOME_REL_PATHS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".azure",
  ".gcloud",
  ".password-store",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  join(".config", "gh"),
  join(".config", "gcloud"),
  join(".config", "b4work"),
  join(".config", "op"),
  join("Library", "Keychains"),
  join("Library", "Application Support", "1Password"),
  join("Library", "Cookies"),
] as const;

/** System directories that must never be exposed to MCP file uploads. */
const ALWAYS_DENIED_POSIX_DIRS = [
  "/etc",
  "/private/etc",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/root",
  "/System",
  "/Library",
  "/sbin",
  "/bin",
  "/usr",
] as const;

/** Broad roots that must never be allowed as work folders or arbitrary target trees. */
const BROAD_POSIX_ROOTS = ["/", "/private", "/var", "/private/var"] as const;

const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

function normForCompare(p: string): string {
  return CASE_INSENSITIVE_FS ? p.toLowerCase() : p;
}

export function isInside(path: string, folder: string): boolean {
  const way = relative(folder, path);
  return way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

function isInsideNormalized(path: string, folder: string): boolean {
  return isInside(normForCompare(path), normForCompare(folder));
}

function isSameNormalized(a: string, b: string): boolean {
  return normForCompare(a) === normForCompare(b);
}

/**
 * Resolves symlinks on the closest existing ancestor so non-existent paths inside denied or
 * symlinked directories (such as `/var/...` -> `/private/var/...`) canonicalize consistently.
 */
async function canonicalizePath(targetPath: string): Promise<string> {
  const abs = resolve(targetPath);
  const direct = await realFolder(abs);
  if (direct !== null) return direct;
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) return abs;
    tail.push(relative(parent, cursor));
    cursor = parent;
    const real = await realFolder(cursor);
    if (real !== null) {
      return join(real, ...tail.reverse());
    }
  }
}

function hasB4WorkTempSegment(targetPath: string): boolean {
  const parts = targetPath.split(/[\\/]+/);
  for (const part of parts) {
    if (!part) continue;
    const lower = part.toLowerCase();
    if (B4WORK_TEMP_DIR_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      return true;
    }
  }
  return false;
}

async function collectAlwaysDeniedDirs(options: WorkFolderOptions = {}): Promise<string[]> {
  const rawHome = homedir();
  const realHome = (await realFolder(rawHome)) ?? resolve(rawHome);
  const candidates: string[] = [
    usualDataDir(rawHome),
    usualDataDir(realHome),
    ...SENSITIVE_HOME_REL_PATHS.map((rel) => join(rawHome, rel)),
    ...SENSITIVE_HOME_REL_PATHS.map((rel) => join(realHome, rel)),
  ];
  if (options.dataDir) candidates.push(options.dataDir);
  if (options.filesDir) candidates.push(options.filesDir);

  if (process.platform === "win32") {
    const winDir = process.env.WINDIR || "C:\\Windows";
    const programData = process.env.ProgramData || "C:\\ProgramData";
    candidates.push(winDir, programData);
  } else {
    candidates.push(...ALWAYS_DENIED_POSIX_DIRS);
  }

  const resolved = await Promise.all(candidates.map(canonicalizePath));
  return [...new Set([...candidates.map((p) => resolve(p)), ...resolved])];
}

function isBroadSystemRoot(candidate: string): boolean {
  if (process.platform === "win32") {
    return dirname(candidate) === candidate;
  }
  return BROAD_POSIX_ROOTS.some((root) => isSameNormalized(candidate, root));
}

function isInsideVarDir(candidate: string): boolean {
  if (process.platform === "win32") return false;
  return isInsideNormalized(candidate, "/var") || isInsideNormalized(candidate, "/private/var");
}

async function resolveAllowedTempFolders(
  tempFolders: readonly string[],
  alwaysDenied: readonly string[],
): Promise<string[]> {
  const resolved = await realFolders(tempFolders);
  return resolved.filter(
    (folder) =>
      !isBroadSystemRoot(folder) &&
      !hasB4WorkTempSegment(folder) &&
      !alwaysDenied.some((denied) => isInsideNormalized(folder, denied)),
  );
}

async function resolveAllowedVarSubtrees(
  tempFolders: readonly string[],
  alwaysDenied: readonly string[],
): Promise<string[]> {
  const osTmp = await realFolder(tmpdir());
  const candidates = osTmp ? [...tempFolders, osTmp] : [...tempFolders];
  return resolveAllowedTempFolders(candidates, alwaysDenied);
}

/**
 * Returns true when `targetPath` is inside a sensitive or protected location (B4Work's data/files
 * folders, B4Work's internal restore/verify/download temp folders, sensitive home credential
 * folders, or OS system directories outside legitimate user temp folders).
 */
export async function isDeniedWorkFilePath(
  targetPath: string,
  tempFolders: readonly string[] = [tmpdir(), "/tmp"],
  options: WorkFolderOptions = {},
): Promise<boolean> {
  const canonical = await canonicalizePath(targetPath);
  if (hasB4WorkTempSegment(canonical) || hasB4WorkTempSegment(resolve(targetPath))) {
    return true;
  }
  const alwaysDenied = await collectAlwaysDeniedDirs(options);
  if (alwaysDenied.some((denied) => isInsideNormalized(canonical, denied))) {
    return true;
  }
  if (isBroadSystemRoot(canonical)) {
    return true;
  }
  if (isInsideVarDir(canonical)) {
    const allowedVarSubtrees = await resolveAllowedVarSubtrees(tempFolders, alwaysDenied);
    if (!allowedVarSubtrees.some((folder) => isInsideNormalized(canonical, folder))) {
      return true;
    }
  }
  return false;
}

/**
 * The folders that an agent can add files from: the ones it works in, and those for temporary
 * files. B4Work can read whatever the user can, but many agents can't, and it must not become a way
 * around their limits. An agent that can read a file elsewhere can also copy it here.
 */
export async function findWorkFolders(
  server: McpServer,
  startedIn: string,
  tempFolders: readonly string[] = [tmpdir(), "/tmp"],
  options: WorkFolderOptions = {},
): Promise<string[]> {
  const home = await realFolder(homedir());
  const alwaysDenied = await collectAlwaysDeniedDirs(options);
  const allowedTemp = await resolveAllowedTempFolders(tempFolders, alwaysDenied);
  const allowedVarSubtrees = await resolveAllowedVarSubtrees(tempFolders, alwaysDenied);
  const work = await realFolders([startedIn, ...(await readRoots(server))]);
  const allowedWork = work.filter((folder) => {
    // Everything is in the home folder, also what an agent never works on
    if (home && isInsideNormalized(home, folder)) return false;
    if (isBroadSystemRoot(folder)) return false;
    if (hasB4WorkTempSegment(folder)) return false;
    if (alwaysDenied.some((denied) => isInsideNormalized(folder, denied))) return false;
    // Never accept broad /var or /private/var roots unless strictly inside an allowed user temp dir
    if (
      isInsideVarDir(folder) &&
      !allowedVarSubtrees.some((tempFolder) => isInsideNormalized(folder, tempFolder))
    ) {
      return false;
    }
    return true;
  });
  return [...new Set([...allowedWork, ...allowedTemp])];
}

/** Some agents say which folders they work in. */
async function readRoots({ server }: McpServer): Promise<string[]> {
  if (!server.getClientCapabilities()?.roots) return [];
  const { roots } = await server.listRoots().catch(() => ({ roots: [] }));
  return roots.flatMap(({ uri }) => {
    if (typeof uri !== "string" || !uri.startsWith("file:")) return [];
    try {
      return [fileURLToPath(uri)];
    } catch {
      return [];
    }
  });
}

async function realFolders(paths: readonly string[]): Promise<string[]> {
  return (await Promise.all(paths.map(realFolder))).flatMap((path) => path ?? []);
}

/** Without symbolic links, and with the letter case of the disk, so that two paths can be compared. */
async function realFolder(path: string): Promise<string | null> {
  return realpath(path).catch(() => null);
}
