import type { AboutStorageSummary } from "./files.ts";

/** One section of CHANGELOG.md, such as "Unreleased" or "1.7.0 - 2026-12-23". */
export interface ChangelogEntry {
  /** Version label such as "1.7.0" or "Unreleased". */
  version: string;
  /** Release date (YYYY-MM-DD) when present in the heading. */
  date: string | null;
  /** Markdown body for this release. */
  notesMd: string;
}

/** Local settings for checking whether a newer release of B4Work is available. */
export interface UpdateSettings {
  /** Off by default: B4Work only reaches out automatically when switched on. */
  autoCheck: boolean;
  /** Optional `owner/repo` override on GitHub; null uses the build's release repository. */
  repository: string | null;
}

export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = {
  autoCheck: false,
  repository: null,
};

export interface UpdateSettingsPatch {
  autoCheck?: boolean;
  repository?: string | null;
}

export type UpdateCheckState = "idle" | "up_to_date" | "update_available" | "unavailable" | "error";

export type UpdateInstallPhase =
  "idle" | "downloading" | "extracting" | "installing" | "restarting" | "failed";

export interface UpdateInstallState {
  /** Whether 1-click in-app install is available on this computer for the active release source. */
  supported: boolean;
  /** Plain-language explanation when 1-click install is unavailable, or null. */
  unsupportedReason: string | null;
  phase: UpdateInstallPhase;
  /** Target version being installed (or whose install failed), e.g. "1.8.0". */
  targetVersion: string | null;
  /** Download progress percentage (0–100) when total size is known, else null. */
  progressPercent: number | null;
  /** Plain-language failure detail when `phase === "failed"`. */
  error: string | null;
  /** ISO timestamp when this install state was last updated. */
  updatedAt: string | null;
}

export const IDLE_UPDATE_INSTALL_STATE: UpdateInstallState = {
  supported: false,
  unsupportedReason: null,
  phase: "idle",
  targetVersion: null,
  progressPercent: null,
  error: null,
  updatedAt: null,
};

export interface UpdateStatus {
  state: UpdateCheckState;
  currentVersion: string;
  /** Resolved GitHub `owner/repo` used to check releases, or null if not configured. */
  repository: string | null;
  /** Where `repository` came from: the user's setting, the release package, or local git. */
  repositorySource: "setting" | "package" | "git" | null;
  autoCheck: boolean;
  checkedAt: string | null;
  latestVersion: string | null;
  tag: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  notesMd: string | null;
  /** Terminal command to install the release when `b4work.tgz` is attached. */
  installCommand: string | null;
  /** Plain-English note when checks are unavailable or failed. */
  message: string | null;
  /** State of 1-click in-app update installation. */
  install: UpdateInstallState;
}

/** Git commit metadata embedded in non-release builds by `pnpm package`. */
export interface BuildInfo {
  /** Short git commit SHA, e.g. `"da8704c"`. */
  commit: string;
  /** Commit date as `YYYY-MM-DD`, e.g. `"2026-12-25"`. */
  date: string;
}

export interface AboutPayload {
  version: string;
  /** Embedded commit and date for non-release builds (null/omitted on tagged releases). */
  build?: BuildInfo | null;
  dataDir: string | null;
  storage?: AboutStorageSummary | null;
  changelog: ChangelogEntry[];
  update: UpdateStatus;
}

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const BUILD_COMMIT_RE = /^[0-9a-f]{4,40}$/i;
const BUILD_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Validates a `{ commit, date }` build metadata object, returning null when absent or malformed. */
export function parseBuildInfo(raw: unknown): BuildInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const commit = typeof obj.commit === "string" ? obj.commit.trim() : "";
  const date = typeof obj.date === "string" ? obj.date.trim() : "";
  if (!BUILD_COMMIT_RE.test(commit)) return null;
  if (date && !BUILD_DATE_RE.test(date)) return null;
  return { commit, date };
}

function formatBuildDate(date: string): string | null {
  const match = BUILD_DATE_RE.exec(date.trim());
  if (!match) return null;
  const month = Number(match[2]);
  const day = Number(match[3]);
  const monthLabel = SHORT_MONTHS[month - 1];
  if (!monthLabel || !Number.isInteger(day) || day < 1 || day > 31) return null;
  return `${monthLabel} ${day}`;
}

/**
 * Formats a human-facing version label, appending commit & date on non-release builds:
 * e.g. `"1.9.0 (da8704c, Dec 25)"`, or clean `"1.9.0"` on releases.
 */
export function formatDisplayVersion(version: string, build?: BuildInfo | null): string {
  if (!build?.commit) return version;
  const formattedDate = formatBuildDate(build.date);
  return formattedDate
    ? `${version} (${build.commit}, ${formattedDate})`
    : `${version} (${build.commit})`;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
const HEADING_DATE_RE = /^(\S+?)(?:\s+[-–—]\s+(\d{4}-\d{2}-\d{2}))?\s*$/;

/** Parses a semantic version like `1.7.0` or `v1.8.0`. Returns null for invalid strings. */
export function parseSemver(
  raw: string,
): { major: number; minor: number; patch: number; prerelease: string | null } | null {
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

/**
 * True when `candidate` is strictly newer than `current`. Pre-release tags are never treated as an
 * upgrade over the matching final version, and invalid versions always return false.
 */
export function isNewerVersion(candidate: string, current: string): boolean {
  const next = parseSemver(candidate);
  const now = parseSemver(current);
  if (!next || !now) return false;
  if (next.major !== now.major) return next.major > now.major;
  if (next.minor !== now.minor) return next.minor > now.minor;
  if (next.patch !== now.patch) return next.patch > now.patch;
  // Same major.minor.patch: only upgrading from a prerelease to a final release counts as newer
  return now.prerelease !== null && next.prerelease === null;
}

/**
 * Normalizes a GitHub repository input (`owner/repo`, `https://github.com/owner/repo(.git)`, or
 * `git@github.com:owner/repo.git`) to `owner/repo`, or returns null if invalid or non-GitHub.
 */
export function normalizeGithubRepo(raw: string): string | null {
  const trimmed = raw.trim().replace(/^git\+(?=https?:\/\/)/i, "");
  if (!trimmed || /\s/.test(trimmed)) return null;
  let path = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.hostname.toLowerCase() !== "github.com") return null;
      if (url.search || url.hash) return null;
      path = url.pathname.replace(/^\/+|\/+$/g, "");
    } catch {
      return null;
    }
  } else if (/^git@github\.com:/i.test(trimmed)) {
    path = trimmed.slice("git@github.com:".length).replace(/^\/+|\/+$/g, "");
  } else if (/^ssh:\/\/git@github\.com\//i.test(trimmed)) {
    path = trimmed.slice("ssh://git@github.com/".length).replace(/^\/+|\/+$/g, "");
  } else if (trimmed.includes("://") || trimmed.includes("@") || trimmed.includes(":")) {
    return null;
  }

  path = path.replace(/\.git$/i, "");
  const parts = path.split("/");
  if (parts.length !== 2) return null;
  const [owner = "", repo = ""] = parts;
  if (
    !REPO_SEGMENT_RE.test(owner) ||
    !REPO_SEGMENT_RE.test(repo) ||
    owner.includes("..") ||
    repo.includes("..")
  ) {
    return null;
  }
  return `${owner}/${repo}`;
}

/** Parses `CHANGELOG.md` (`## <version> [- YYYY-MM-DD]` sections) into ordered entries. */
export function parseChangelog(markdown: string): ChangelogEntry[] {
  const entries: ChangelogEntry[] = [];
  const normalized = markdown.replace(/\r\n/g, "\n");
  const sections = normalized.split(/^## /m).slice(1);
  for (const section of sections) {
    const newline = section.indexOf("\n");
    if (newline === -1) continue;
    const heading = section.slice(0, newline).trim();
    const notesMd = section.slice(newline + 1).trim();
    if (!heading || !notesMd) continue;
    const match = HEADING_DATE_RE.exec(heading);
    const version = match?.[1] ?? heading;
    const date = match?.[2] ?? null;
    entries.push({ version, date, notesMd });
  }
  return entries;
}
