import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type {
  SpaceGitChangedFile,
  SpaceGitCommit,
  SpaceGitDiffBucket,
  SpaceGitDiffStatFile,
  SpaceGitDiffSummary,
  SpaceGitStatus,
  SpaceGitWorktree,
} from "@b4work/contracts";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_CHANGED_FILES_RETURNED = 30;
const MAX_RECENT_COMMITS = 8;

const GIT_ENV_STRIP_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CEILING_DIRECTORIES",
  "GIT_ALLOW_PROTOCOL",
  "GIT_NO_LAZY_FETCH",
  "GIT_EXTERNAL_DIFF",
  "GIT_PAGER",
  "PAGER",
  "GPG_PROGRAM",
  "GIT_EXEC_PATH",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
] as const;

const BLOCKED_SYSTEM_PREFIXES = [
  "/etc",
  "/private/etc",
  "/system",
  "/usr",
  "/bin",
  "/sbin",
  "/dev",
  "/proc",
  "/sys",
  "/boot",
  "/root",
  "/library",
  "/applications",
  "c:\\windows",
  "c:\\program files",
  "c:\\program files (x86)",
] as const;

const BLOCKED_HOME_SUBDIRS = [".ssh", ".gnupg", ".aws", ".kube", ".config/gh"] as const;

export interface GitCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface GitCommandRunOptions {
  extraConfig?: ReadonlyArray<readonly [string, string]>;
}

export type GitCommandRunner = (
  repoPath: string,
  args: string[],
  options?: GitCommandRunOptions,
) => Promise<GitCommandResult>;

function getRealHomeDir(): string | null {
  try {
    return realpathSync(homedir());
  } catch {
    return homedir() || null;
  }
}

function buildCleanGitEnv(
  extraConfig?: ReadonlyArray<readonly [string, string]>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_ENV_STRIP_KEYS) {
    delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_CONFIG_KEY_") || key.startsWith("GIT_CONFIG_VALUE_")) {
      delete env[key];
    }
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  // Use a randomized protocol token containing `_` so no Git alias (`alias.remote-*`) or transport
  // can match it, blocking lazy-fetch RCE even on Git < 2.45 where GIT_NO_LAZY_FETCH is ignored.
  env.GIT_ALLOW_PROTOCOL = `b4work_deny_${randomBytes(8).toString("hex")}`;
  env.GIT_NO_LAZY_FETCH = "1";
  const realHome = getRealHomeDir();
  if (realHome) {
    env.GIT_CEILING_DIRECTORIES = realHome;
  }
  env.LC_ALL = "C";
  if (extraConfig && extraConfig.length > 0) {
    env.GIT_CONFIG_COUNT = String(extraConfig.length);
    for (let i = 0; i < extraConfig.length; i += 1) {
      const pair = extraConfig[i];
      if (!pair) continue;
      env[`GIT_CONFIG_KEY_${i}`] = pair[0];
      env[`GIT_CONFIG_VALUE_${i}`] = pair[1];
    }
  }
  return env;
}

export const defaultGitRunner: GitCommandRunner = async (repoPath, args, runOptions) => {
  try {
    const { stdout, stderr } = await execFileAsync(
      "git",
      [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "diff.external=",
        "-c",
        "safe.bareRepository=explicit",
        "-c",
        "core.pager=cat",
        "-c",
        "protocol.ext.allow=never",
        "-c",
        "log.showSignature=false",
        "-c",
        "gpg.program=/dev/null",
        "-C",
        repoPath,
        ...args,
      ],
      {
        env: buildCleanGitEnv(runOptions?.extraConfig),
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: "utf8",
      },
    );
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      killed?: boolean;
      signal?: string;
    };
    if (e.code === "ENOENT") {
      return { stdout: "", stderr: "ENOENT", exitCode: 127 };
    }
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return { stdout: "", stderr: "MAXBUFFER", exitCode: 125 };
    }
    if (e.killed || e.signal === "SIGTERM" || e.code === "ETIMEDOUT") {
      return { stdout: "", stderr: "TIMEOUT", exitCode: 124 };
    }
    const exitCode = typeof e.code === "number" ? e.code : 126;
    return {
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : "",
      exitCode,
    };
  }
};

function normalizePathForCompare(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  return (trimmed || "/").toLowerCase();
}

function isInsideOrEqual(targetLower: string, prefixLower: string): boolean {
  if (targetLower === prefixLower) return true;
  if (prefixLower === "/") return true;
  return targetLower.startsWith(`${prefixLower}/`) || targetLower.startsWith(`${prefixLower}\\`);
}

function isBlockedRepoPath(realPath: string): boolean {
  const norm = normalizePathForCompare(realPath);
  if (norm === "/" || /^[a-z]:$/.test(norm)) return true;

  // Always allow temp directories (e.g. /tmp, /private/tmp, /var/folders/... on macOS)
  const tmpRoots = [tmpdir(), "/tmp", "/private/tmp"].map((t) => {
    try {
      return normalizePathForCompare(realpathSync(t));
    } catch {
      return normalizePathForCompare(t);
    }
  });
  if (tmpRoots.some((root) => isInsideOrEqual(norm, root))) {
    return false;
  }

  for (const prefix of BLOCKED_SYSTEM_PREFIXES) {
    if (isInsideOrEqual(norm, prefix)) return true;
  }

  // Block `/var` except `/var/folders` / tmp handled above
  if (isInsideOrEqual(norm, "/var") || isInsideOrEqual(norm, "/private/var")) {
    return true;
  }

  // Block sensitive dotfiles inside home directory (and bare $HOME unless $HOME/.git exists)
  let homeReal: string | null = null;
  try {
    homeReal = realpathSync(homedir());
  } catch {
    homeReal = homedir();
  }
  if (homeReal) {
    const homeLower = normalizePathForCompare(homeReal);
    if (norm === homeLower && !existsSync(join(homeReal, ".git"))) {
      return true;
    }
    for (const sub of BLOCKED_HOME_SUBDIRS) {
      if (isInsideOrEqual(norm, normalizePathForCompare(join(homeReal, sub)))) {
        return true;
      }
    }
  }

  return false;
}

export function resolveSafeRepoPath(
  rawPath: string,
): { ok: true; realPath: string } | { ok: false; error: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, error: "Write where the folder is." };
  }
  if (trimmed.includes("\0") || /[\r\n]/.test(trimmed)) {
    return { ok: false, error: "This can't be the path of a folder." };
  }

  const expanded =
    trimmed === "~"
      ? homedir()
      : trimmed.startsWith("~/") || trimmed.startsWith(`~${sep}`)
        ? join(homedir(), trimmed.slice(2))
        : trimmed;

  if (!isAbsolute(expanded)) {
    return { ok: false, error: 'Write the whole path, such as "~/projects/website".' };
  }

  const abs = resolve(expanded);
  let realPath: string;
  try {
    realPath = realpathSync(abs);
  } catch {
    return { ok: false, error: "There is no folder at this path." };
  }

  try {
    if (!statSync(realPath).isDirectory()) {
      return { ok: false, error: "This is a file, not a folder." };
    }
  } catch {
    return { ok: false, error: "B4Work can't open this folder." };
  }

  if (isBlockedRepoPath(realPath)) {
    return {
      ok: false,
      error:
        "B4Work stays out of this folder, because it can hold private or system files. Choose the folder of one project.",
    };
  }

  return { ok: true, realPath };
}

function splitFirstNSpaces(line: string, count: number): { fields: string[]; rest: string } | null {
  const fields: string[] = [];
  let cursor = 0;
  for (let i = 0; i < count; i += 1) {
    const nextSpace = line.indexOf(" ", cursor);
    if (nextSpace === -1) return null;
    fields.push(line.slice(cursor, nextSpace));
    cursor = nextSpace + 1;
  }
  return { fields, rest: line.slice(cursor) };
}

export interface ParsedPorcelainV2 {
  branch: string | null;
  headShort: string | null;
  detached: boolean;
  unborn: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  conflictedCount: number;
  changedFiles: SpaceGitChangedFile[];
  totalChangedFiles: number;
}

export function parseGitStatusPorcelainV2(stdout: string): ParsedPorcelainV2 {
  let branch: string | null = null;
  let headShort: string | null = null;
  let detached = false;
  let unborn = false;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  let conflictedCount = 0;
  const allFiles: SpaceGitChangedFile[] = [];

  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;

    if (token.startsWith("# ")) {
      if (token.startsWith("# branch.oid ")) {
        const oid = token.slice("# branch.oid ".length).trim();
        if (oid === "(initial)") {
          unborn = true;
          headShort = null;
        } else if (oid) {
          headShort = oid.slice(0, 8);
        }
      } else if (token.startsWith("# branch.head ")) {
        const head = token.slice("# branch.head ".length).trim();
        if (head === "(detached)") {
          detached = true;
          branch = null;
        } else if (head) {
          branch = head;
        }
      } else if (token.startsWith("# branch.upstream ")) {
        upstream = token.slice("# branch.upstream ".length).trim() || null;
      } else if (token.startsWith("# branch.ab ")) {
        const m = token.slice("# branch.ab ".length).match(/^\+(\d+)\s+-(\d+)$/);
        if (m) {
          ahead = Number.parseInt(m[1] ?? "0", 10);
          behind = Number.parseInt(m[2] ?? "0", 10);
        }
      }
      continue;
    }

    if (token.startsWith("1 ")) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parsed = splitFirstNSpaces(token, 8);
      if (!parsed) continue;
      const xy = parsed.fields[1] ?? "..";
      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") stagedCount += 1;
      if (y !== ".") unstagedCount += 1;
      allFiles.push({
        path: parsed.rest,
        status: y !== "." ? "modified" : "staged",
      });
      continue;
    }

    if (token.startsWith("2 ")) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>\0<origPath>\0
      const parsed = splitFirstNSpaces(token, 9);
      // ALWAYS consume the trailing <origPath> NUL token so we never treat it as a separate record!
      i += 1;
      if (!parsed) continue;
      const xy = parsed.fields[1] ?? "..";
      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") stagedCount += 1;
      if (y !== ".") unstagedCount += 1;
      allFiles.push({
        path: parsed.rest,
        status: "renamed",
      });
      continue;
    }

    if (token.startsWith("u ")) {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parsed = splitFirstNSpaces(token, 10);
      if (!parsed) continue;
      conflictedCount += 1;
      allFiles.push({
        path: parsed.rest,
        status: "conflicted",
      });
      continue;
    }

    if (token.startsWith("? ")) {
      untrackedCount += 1;
      allFiles.push({
        path: token.slice(2),
        status: "untracked",
      });
    }
  }

  return {
    branch,
    headShort,
    detached,
    unborn,
    upstream,
    ahead,
    behind,
    stagedCount,
    unstagedCount,
    untrackedCount,
    conflictedCount,
    changedFiles: allFiles.slice(0, MAX_CHANGED_FILES_RETURNED),
    totalChangedFiles: allFiles.length,
  };
}

function tryRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function sanitizeWorktreeDisplayPath(
  wtPath: string,
  mainPath: string,
): {
  name: string;
  displayPath: string;
} {
  const name = basename(wtPath) || "worktree";
  const normWt = normalizePathForCompare(wtPath);
  const normMain = normalizePathForCompare(mainPath);
  if (normWt === normMain) {
    return { name, displayPath: "." };
  }
  const rel = relative(mainPath, wtPath).replace(/\\/g, "/");
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    return { name, displayPath: rel };
  }
  if (normalizePathForCompare(dirname(wtPath)) === normalizePathForCompare(dirname(mainPath))) {
    return { name, displayPath: `../${name}` };
  }
  return { name, displayPath: name };
}

export function parseGitWorktreeListPorcelain(
  stdout: string,
  currentRepoRoot: string,
): SpaceGitWorktree[] {
  const rawRecords: Array<{
    path: string;
    headShort: string | null;
    branch: string | null;
    isBare: boolean;
    isDetached: boolean;
    isLocked: boolean;
    isPrunable: boolean;
  }> = [];

  let current: (typeof rawRecords)[number] | null = null;
  const tokens = stdout.split("\0");
  for (const token of tokens) {
    if (token === "") {
      if (current) {
        rawRecords.push(current);
        current = null;
      }
      continue;
    }
    if (token.startsWith("worktree ")) {
      if (current) rawRecords.push(current);
      current = {
        path: token.slice("worktree ".length),
        headShort: null,
        branch: null,
        isBare: false,
        isDetached: false,
        isLocked: false,
        isPrunable: false,
      };
      continue;
    }
    if (!current) continue;
    if (token.startsWith("HEAD ")) {
      const oid = token.slice("HEAD ".length).trim();
      current.headShort = oid && !/^0+$/.test(oid) ? oid.slice(0, 8) : null;
    } else if (token.startsWith("branch ")) {
      const ref = token.slice("branch ".length).trim();
      current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    } else if (token === "bare") {
      current.isBare = true;
    } else if (token === "detached") {
      current.isDetached = true;
    } else if (token === "locked" || token.startsWith("locked ")) {
      current.isLocked = true;
    } else if (token === "prunable" || token.startsWith("prunable ")) {
      current.isPrunable = true;
    }
  }
  if (current) rawRecords.push(current);

  if (rawRecords.length === 0) return [];
  const mainReal = tryRealpath(rawRecords[0]?.path ?? currentRepoRoot);
  const currentReal = tryRealpath(currentRepoRoot);
  const mainNorm = normalizePathForCompare(mainReal);
  const currentNorm = normalizePathForCompare(currentReal);

  return rawRecords.map((rec, idx) => {
    const recReal = tryRealpath(rec.path);
    const recNorm = normalizePathForCompare(recReal);
    const { name, displayPath } = sanitizeWorktreeDisplayPath(recReal, mainReal);
    return {
      name,
      displayPath,
      branch: rec.branch,
      headShort: rec.headShort,
      isMain: idx === 0 || recNorm === mainNorm,
      isCurrent: recNorm === currentNorm,
      isBare: rec.isBare,
      isDetached: rec.isDetached,
      isLocked: rec.isLocked,
      isPrunable: rec.isPrunable,
    };
  });
}

export function parseGitRecentCommits(stdout: string): SpaceGitCommit[] {
  const commits: SpaceGitCommit[] = [];
  for (const record of stdout.split("\x1e")) {
    const trimmed = record.replace(/^\r?\n+/, "");
    if (!trimmed) continue;
    const parts = trimmed.split("\x1f");
    if (parts.length < 5) continue;
    const hash = (parts[0] ?? "").trim();
    const shortHash = (parts[1] ?? "").trim();
    const authorName = (parts[2] ?? "").trim();
    const authoredAt = (parts[3] ?? "").trim();
    const subject = parts.slice(4).join(" ").trim();
    if (!hash || !shortHash) continue;
    commits.push({ hash, shortHash, subject, authorName, authoredAt });
  }
  return commits.slice(0, MAX_RECENT_COMMITS);
}

function emptyRepoStatus(
  configured: boolean,
  error: string | null,
  checkedAt: string,
): SpaceGitStatus {
  return {
    configured,
    available: false,
    repoName: null,
    branch: null,
    headShort: null,
    detached: false,
    unborn: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    dirty: false,
    changedFiles: [],
    totalChangedFiles: 0,
    diffSummary: null,
    worktrees: [],
    recentCommits: [],
    error,
    checkedAt,
  };
}

export function parseGitDiffNumstatZ(stdout: string): SpaceGitDiffBucket {
  const files: SpaceGitDiffStatFile[] = [];
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;

  for (const token of stdout.split("\0")) {
    if (!token) continue;
    const firstTab = token.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;
    const rawIns = token.slice(0, firstTab);
    const rawDel = token.slice(firstTab + 1, secondTab);
    const filePath = token.slice(secondTab + 1);
    if (!filePath) continue;

    const binary = rawIns === "-" || rawDel === "-";
    const ins = binary ? 0 : Math.max(0, Number.parseInt(rawIns, 10) || 0);
    const del = binary ? 0 : Math.max(0, Number.parseInt(rawDel, 10) || 0);
    filesChanged += 1;
    insertions += ins;
    deletions += del;
    if (files.length < MAX_CHANGED_FILES_RETURNED) {
      files.push({ path: filePath, insertions: ins, deletions: del, binary });
    }
  }

  return { filesChanged, insertions, deletions, files };
}

function emptyDiffBucket(): SpaceGitDiffBucket {
  return { filesChanged: 0, insertions: 0, deletions: 0, files: [] };
}

/** Git runs programs that its settings name, so what can't be read there can't be ruled out. */
const UNSAFE_CONFIG = "B4Work can't read the Git settings of this folder, so it stays out of it.";

export async function inspectSpaceGitRepo(
  repoPath: string | null,
  options: {
    runner?: GitCommandRunner;
    skipFsCheck?: boolean;
    nowIso?: string;
  } = {},
): Promise<SpaceGitStatus> {
  const checkedAt = options.nowIso ?? new Date().toISOString();
  if (!repoPath || !repoPath.trim()) {
    return emptyRepoStatus(false, null, checkedAt);
  }

  let safePath: string;
  if (options.skipFsCheck) {
    safePath = repoPath.trim();
  } else {
    const resolved = resolveSafeRepoPath(repoPath);
    if (!resolved.ok) {
      return emptyRepoStatus(true, resolved.error, checkedAt);
    }
    safePath = resolved.realPath;
  }

  const runner = options.runner ?? defaultGitRunner;

  const topRes = await runner(safePath, ["rev-parse", "--show-toplevel"]);
  if (topRes.exitCode === 127) {
    return emptyRepoStatus(true, "Git isn't installed on this computer.", checkedAt);
  }
  if (topRes.exitCode === 124) {
    return emptyRepoStatus(true, "Git took too long to answer.", checkedAt);
  }
  if (topRes.exitCode !== 0 || !topRes.stdout.trim()) {
    return emptyRepoStatus(true, "There is no Git repository in this folder.", checkedAt);
  }

  const topLevel = topRes.stdout.trim();
  if (!options.skipFsCheck) {
    const topResolved = resolveSafeRepoPath(topLevel);
    if (!topResolved.ok) {
      return emptyRepoStatus(
        true,
        "The Git repository of this folder starts in a folder that B4Work stays out of.",
        checkedAt,
      );
    }
    const realHome = getRealHomeDir();
    if (
      realHome &&
      normalizePathForCompare(topResolved.realPath) === normalizePathForCompare(realHome) &&
      normalizePathForCompare(safePath) !== normalizePathForCompare(realHome)
    ) {
      return emptyRepoStatus(
        true,
        "The Git repository of this folder starts in a folder that B4Work stays out of.",
        checkedAt,
      );
    }
  }

  // Enumerate ALL configured `filter.*` entries (read-only `git config`) and neutralize their
  // clean/process/smudge/required commands via GIT_CONFIG_COUNT/KEY/VALUE before invoking `status` or `log`!
  // Fail closed on timeouts, buffer overflow, non-UTF-8 names, excessive filter counts, or unparseable keys!
  const filterCfgRes = await runner(safePath, [
    "config",
    "--name-only",
    "-z",
    "--get-regexp",
    "^filter\\.",
  ]);
  if (filterCfgRes.exitCode === 124) {
    return emptyRepoStatus(true, "Git took too long to answer.", checkedAt);
  }
  const noFilterMatches =
    filterCfgRes.exitCode === 1 && filterCfgRes.stdout === "" && filterCfgRes.stderr === "";
  if (filterCfgRes.exitCode !== 0 && !noFilterMatches) {
    return emptyRepoStatus(true, UNSAFE_CONFIG, checkedAt);
  }
  if (filterCfgRes.stdout.includes("\uFFFD")) {
    return emptyRepoStatus(true, UNSAFE_CONFIG, checkedAt);
  }

  const filterNeutralizeConfig: Array<readonly [string, string]> = [];
  if (filterCfgRes.exitCode === 0 && filterCfgRes.stdout) {
    const filterNames = new Set<string>();
    for (const rawKey of filterCfgRes.stdout.split("\0")) {
      if (!rawKey) continue;
      // Git config keys are `filter.<subsection>.<var>` (subsection may be empty `""` or contain
      // U+2028/newlines/dots!) or 2-part `filter.<var>`. Fail closed on anything unparseable.
      const threePart = rawKey.match(/^filter\.([\s\S]*)\.([^.]+)$/);
      if (threePart && threePart[1] !== undefined) {
        filterNames.add(threePart[1]);
        continue;
      }
      if (/^filter\.[^.]+$/.test(rawKey)) {
        continue;
      }
      return emptyRepoStatus(true, UNSAFE_CONFIG, checkedAt);
    }
    if (filterNames.size > 200) {
      return emptyRepoStatus(true, UNSAFE_CONFIG, checkedAt);
    }
    for (const name of filterNames) {
      filterNeutralizeConfig.push(
        [`filter.${name}.clean`, ""],
        [`filter.${name}.process`, ""],
        [`filter.${name}.smudge`, ""],
        [`filter.${name}.required`, "false"],
      );
    }
  }

  const hardenedRunOpts: GitCommandRunOptions | undefined =
    filterNeutralizeConfig.length > 0 ? { extraConfig: filterNeutralizeConfig } : undefined;

  const [statusRes, wtRes, logRes] = await Promise.all([
    runner(
      safePath,
      ["status", "--porcelain=v2", "--branch", "-uall", "--ignore-submodules=all", "-z"],
      hardenedRunOpts,
    ),
    runner(safePath, ["worktree", "list", "--porcelain", "-z"], hardenedRunOpts),
    runner(
      safePath,
      ["log", "-n", String(MAX_RECENT_COMMITS), "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e"],
      hardenedRunOpts,
    ),
  ]);

  if (statusRes.exitCode === 124 || wtRes.exitCode === 124 || logRes.exitCode === 124) {
    return emptyRepoStatus(true, "Git took too long to answer.", checkedAt);
  }
  if (statusRes.exitCode !== 0) {
    return emptyRepoStatus(true, "Git could not read this folder.", checkedAt);
  }

  const parsedStatus = parseGitStatusPorcelainV2(statusRes.stdout);
  const worktrees =
    wtRes.exitCode === 0 ? parseGitWorktreeListPorcelain(wtRes.stdout, topLevel) : [];
  const recentCommits = logRes.exitCode === 0 ? parseGitRecentCommits(logRes.stdout) : [];
  const dirty =
    parsedStatus.stagedCount > 0 ||
    parsedStatus.unstagedCount > 0 ||
    parsedStatus.untrackedCount > 0 ||
    parsedStatus.conflictedCount > 0;

  // Read-only diff stats ONLY when staged or unstaged changes exist (0 subprocesses on clean repos!).
  // Always pass `--ignore-submodules=all --no-ext-diff --no-textconv` so submodule `.git/modules/*/config`
  // filters or custom diff drivers can NEVER execute during diff!
  let diffSummary: SpaceGitDiffSummary | null = null;
  if (parsedStatus.stagedCount > 0 || parsedStatus.unstagedCount > 0) {
    const [stagedDiffRes, unstagedDiffRes] = await Promise.all([
      parsedStatus.stagedCount > 0
        ? runner(
            safePath,
            [
              "diff",
              "--cached",
              "--ignore-submodules=all",
              "--no-ext-diff",
              "--no-textconv",
              "--numstat",
              "--no-renames",
              "-z",
            ],
            hardenedRunOpts,
          )
        : Promise.resolve(null),
      parsedStatus.unstagedCount > 0
        ? runner(
            safePath,
            [
              "diff",
              "--ignore-submodules=all",
              "--no-ext-diff",
              "--no-textconv",
              "--numstat",
              "--no-renames",
              "-z",
            ],
            hardenedRunOpts,
          )
        : Promise.resolve(null),
    ]);
    const diffFailed =
      (stagedDiffRes !== null && stagedDiffRes.exitCode !== 0) ||
      (unstagedDiffRes !== null && unstagedDiffRes.exitCode !== 0);
    if (!diffFailed) {
      const staged = stagedDiffRes ? parseGitDiffNumstatZ(stagedDiffRes.stdout) : emptyDiffBucket();
      const unstaged = unstagedDiffRes
        ? parseGitDiffNumstatZ(unstagedDiffRes.stdout)
        : emptyDiffBucket();
      diffSummary = {
        staged,
        unstaged,
        totalInsertions: staged.insertions + unstaged.insertions,
        totalDeletions: staged.deletions + unstaged.deletions,
      };
    }
  }

  return {
    configured: true,
    available: true,
    repoName: basename(topLevel) || "repo",
    branch: parsedStatus.branch,
    headShort: parsedStatus.headShort,
    detached: parsedStatus.detached,
    unborn: parsedStatus.unborn,
    upstream: parsedStatus.upstream,
    ahead: parsedStatus.ahead,
    behind: parsedStatus.behind,
    stagedCount: parsedStatus.stagedCount,
    unstagedCount: parsedStatus.unstagedCount,
    untrackedCount: parsedStatus.untrackedCount,
    conflictedCount: parsedStatus.conflictedCount,
    dirty,
    changedFiles: parsedStatus.changedFiles,
    totalChangedFiles: parsedStatus.totalChangedFiles,
    diffSummary,
    worktrees,
    recentCommits,
    error: null,
    checkedAt,
  };
}
