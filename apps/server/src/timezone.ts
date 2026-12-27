import { readFileSync, readlinkSync, realpathSync } from "node:fs";
import {
  canonicalizeIanaTimeZone,
  isGenericUtcTimeZone,
  isValidIanaTimeZone,
} from "@b4work/contracts";

/** Default minimum interval between host filesystem time zone checks (5 seconds). */
export const DEFAULT_TIMEZONE_CHECK_INTERVAL_MS = 5_000;

const LOCALTIME_PATH = "/etc/localtime";
const ETC_TIMEZONE_PATH = "/etc/timezone";

/**
 * Matches the last `zoneinfo/` (or `zoneinfo.<suffix>/`) segment in a symlink target, stripping
 * optional `posix/` or `right/` tzdata subdirectories and trailing slashes.
 */
const ZONEINFO_PATH_RE = /(?:^|.*\/)zoneinfo(?:\.[^/]+)?\/(?:(?:posix|right)\/)?(.+?)\/*$/;

/** Captured once at module load before any runtime sync touches `process.env.TZ`. */
const STARTUP_ENV_TZ = process.env.TZ?.trim() || null;
const STARTUP_PROCESS_TZ = readProcessTimeZone();

function readProcessTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * Extracts and validates an IANA time zone name from a `/etc/localtime` symlink target or
 * resolved realpath (macOS & Linux). Returns null when the path doesn't point into `zoneinfo/`
 * or names an invalid time zone.
 */
export function parseZoneInfoPath(target: string): string | null {
  const normalized = target.trim();
  if (!normalized) return null;
  const match = ZONEINFO_PATH_RE.exec(normalized);
  if (!match?.[1]) return null;
  const candidate = match[1].trim();
  return isValidIanaTimeZone(candidate) ? candidate : null;
}

/**
 * Parses `/etc/timezone` contents (used on Debian/Ubuntu when `/etc/localtime` is a regular file).
 * Ignores blank lines and `#` comments, returning the first valid IANA time zone or null.
 */
export function parseEtcTimezone(content: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    return isValidIanaTimeZone(line) ? line : null;
  }
  return null;
}

export interface SystemTimezoneFs {
  readlinkSync: (path: string) => string;
  realpathSync: (path: string) => string;
  readFileSync: (path: string, encoding: "utf8") => string;
}

const DEFAULT_FS: SystemTimezoneFs = {
  readlinkSync: (path) => readlinkSync(path, "utf8"),
  realpathSync: (path) => realpathSync(path, "utf8"),
  readFileSync: (path, encoding) => readFileSync(path, encoding),
};

/**
 * Detects the host OS IANA time zone on POSIX systems (macOS / Linux):
 * 1. Read `/etc/localtime` symlink target (`readlinkSync`).
 * 2. Resolve multi-hop `/etc/localtime` symlinks (`realpathSync`).
 * 3. Fall back to `/etc/timezone` (Debian/Ubuntu).
 * Returns null on Windows or whenever no valid zone can be determined.
 */
export function detectSystemTimeZone(
  options: {
    platform?: NodeJS.Platform;
    fs?: Partial<SystemTimezoneFs>;
    localtimePath?: string;
    etcTimezonePath?: string;
  } = {},
): string | null {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return null;

  const fsImpl: SystemTimezoneFs = {
    readlinkSync: options.fs?.readlinkSync ?? DEFAULT_FS.readlinkSync,
    realpathSync: options.fs?.realpathSync ?? DEFAULT_FS.realpathSync,
    readFileSync: options.fs?.readFileSync ?? DEFAULT_FS.readFileSync,
  };
  const localtimePath = options.localtimePath ?? LOCALTIME_PATH;
  const etcTimezonePath = options.etcTimezonePath ?? ETC_TIMEZONE_PATH;

  try {
    const linkTarget = fsImpl.readlinkSync(localtimePath);
    const parsed = parseZoneInfoPath(linkTarget);
    if (parsed) return parsed;
  } catch {
    // Missing or not a symlink — fall through to realpath / /etc/timezone
  }

  try {
    const realTarget = fsImpl.realpathSync(localtimePath);
    const parsed = parseZoneInfoPath(realTarget);
    if (parsed) return parsed;
  } catch {
    // Missing or unreadable — fall through to /etc/timezone
  }

  try {
    const content = fsImpl.readFileSync(etcTimezonePath, "utf8");
    return parseEtcTimezone(content);
  } catch {
    return null;
  }
}

export interface TimezoneChangeEvent {
  previous: string;
  current: string;
}

export interface TimezoneSync {
  /** True when `TZ` was explicitly configured in the environment at startup (auto-sync disabled). */
  readonly pinned: boolean;
  /** Returns the current active IANA time zone. */
  getCurrentTimeZone(): string;
  /**
   * Checks the host OS time zone if at least `minIntervalMs` has elapsed since the last check.
   * Returns true if the process time zone changed.
   */
  syncIfDue(): boolean;
  /**
   * Checks the host OS time zone immediately, bypassing the throttle window.
   * Returns true if the process time zone changed.
   */
  syncNow(): boolean;
  /**
   * Accepts a browser-reported IANA time zone hint (for Windows where `/etc/localtime` is absent).
   * Ignored when startup `TZ` is pinned, on non-Windows platforms, for malformed/invalid strings,
   * or for generic UTC aliases (e.g. `UTC`, `Etc/UTC`) used by privacy-hardened browsers.
   * Returns true if the process time zone changed.
   */
  applyBrowserHint(hint: string | null | undefined): boolean;
  /**
   * Accepts a daemon-reported IANA time zone (used by long-lived Windows `b4work mcp` processes
   * connected to a live daemon). Ignored when startup `TZ` is pinned, on non-Windows platforms,
   * or when malformed/invalid.
   */
  applyDaemonHint(hint: string | null | undefined): boolean;
  /** Subscribes to runtime time zone changes. Returns an unsubscribe function. */
  onChange(listener: (event: TimezoneChangeEvent) => void): () => void;
}

export interface CreateTimezoneSyncOptions {
  /** Minimum milliseconds between throttled filesystem checks (defaults to 5000 ms). */
  minIntervalMs?: number;
  /** Platform override for testing (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /**
   * Explicit startup `TZ` override for testing.
   * When omitted, uses `env.TZ` if `env` is supplied, otherwise the startup `process.env.TZ`
   * captured when this module loaded.
   */
  pinnedTz?: string | null;
  /** Optional initial process time zone override for testing. */
  initialTimeZone?: string;
  /** Optional environment object override (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Optional clock override for deterministic throttle tests (defaults to `Date.now`). */
  now?: () => number;
  /** Optional custom apply callback (defaults to setting `env.TZ = zone`). */
  applyTimeZone?: (zone: string) => void;
  /** Optional filesystem overrides for POSIX detection tests. */
  fs?: Partial<SystemTimezoneFs>;
  /** Optional path override for `/etc/localtime`. */
  localtimePath?: string;
  /** Optional path override for `/etc/timezone`. */
  etcTimezonePath?: string;
}

export function createTimezoneSync(options: CreateTimezoneSyncOptions = {}): TimezoneSync {
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_TIMEZONE_CHECK_INTERVAL_MS;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const applyTimeZone =
    options.applyTimeZone ??
    ((zone: string) => {
      env.TZ = zone;
    });

  const resolvedPinnedTz =
    options.pinnedTz !== undefined
      ? options.pinnedTz?.trim() || null
      : options.env !== undefined
        ? options.env.TZ?.trim() || null
        : STARTUP_ENV_TZ;

  const pinned = resolvedPinnedTz !== null;

  let currentZone =
    options.initialTimeZone ??
    (resolvedPinnedTz && isValidIanaTimeZone(resolvedPinnedTz)
      ? resolvedPinnedTz
      : options.env !== undefined
        ? readProcessTimeZone()
        : STARTUP_PROCESS_TZ);
  let currentCanonical = canonicalizeIanaTimeZone(currentZone) ?? currentZone;
  let lastCheckMs = Number.NEGATIVE_INFINITY;
  const listeners = new Set<(event: TimezoneChangeEvent) => void>();

  function applyIfChanged(nextZone: string): boolean {
    const nextCanonical = canonicalizeIanaTimeZone(nextZone);
    if (!nextCanonical) return false;
    if (nextCanonical === currentCanonical) return false;

    const previous = currentZone;
    applyTimeZone(nextZone);
    currentZone = nextZone;
    currentCanonical = nextCanonical;

    const event: TimezoneChangeEvent = { previous, current: nextZone };
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (err) {
        console.error("[b4work-timezone] change listener threw:", err);
      }
    }
    return true;
  }

  function syncNow(): boolean {
    if (pinned) return false;
    lastCheckMs = now();
    const detected = detectSystemTimeZone({
      platform,
      fs: options.fs,
      localtimePath: options.localtimePath,
      etcTimezonePath: options.etcTimezonePath,
    });
    if (!detected) return false;
    return applyIfChanged(detected);
  }

  function syncIfDue(): boolean {
    if (pinned) return false;
    const currentNow = now();
    if (currentNow >= lastCheckMs && currentNow - lastCheckMs < minIntervalMs) {
      return false;
    }
    return syncNow();
  }

  function applyHint(
    hint: string | null | undefined,
    { ignoreGenericUtc }: { ignoreGenericUtc: boolean },
  ): boolean {
    if (pinned || platform !== "win32" || !hint) return false;
    const trimmed = hint.trim();
    if (!trimmed || !isValidIanaTimeZone(trimmed)) return false;
    if (ignoreGenericUtc && isGenericUtcTimeZone(trimmed)) return false;
    return applyIfChanged(trimmed);
  }

  return {
    pinned,
    getCurrentTimeZone: () => currentZone,
    syncIfDue,
    syncNow,
    applyBrowserHint: (hint) => applyHint(hint, { ignoreGenericUtc: true }),
    applyDaemonHint: (hint) => applyHint(hint, { ignoreGenericUtc: false }),
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

let defaultTimezoneSync: TimezoneSync | null = null;

/** Shared process-wide time zone synchronizer used by the daemon, scheduler, and MCP server. */
export function getDefaultTimezoneSync(): TimezoneSync {
  defaultTimezoneSync ??= createTimezoneSync();
  return defaultTimezoneSync;
}
