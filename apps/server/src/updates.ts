import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
  B4WORK_VERSION,
  type ChangelogEntry,
  isNewerVersion,
  normalizeGithubRepo,
  parseChangelog,
  parseSemver,
  type UpdateInstallPhase,
  type UpdateInstallState,
  type UpdateSettingsPatch,
  type UpdateStatus,
} from "@b4work/contracts";
import {
  type B4WorkCore,
  B4WorkError,
  getUpdateCache,
  getUpdateSettings,
  type MutationOptions,
  saveUpdateCache,
  type UpdateCheckCache,
  updateUpdateSettings,
} from "@b4work/core";
import {
  acquireInstallLock,
  DEFAULT_STALE_INSTALL_LOCK_MS,
  INSTALL_LOCK_BUSY_MESSAGE,
  INSTALL_LOCK_TOKEN_ENV,
  installLockPath,
  isInstallLocked,
} from "./installLock.ts";
import {
  CHANGELOG_PATH,
  isUsualDbPath,
  lastingNodePath,
  RELEASE_DIR,
  RELEASE_MANIFEST_PATH,
} from "./paths.ts";
import { extractReleaseTarball, MAX_TARBALL_COMPRESSED_BYTES } from "./updateTarball.ts";

const execFileAsync = promisify(execFile);

const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const AUTO_CHECK_POLL_MS = 60 * 60 * 1000;
const AUTO_CHECK_INITIAL_DELAY_MS = 15_000;
const FETCH_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
export const STALE_INSTALL_MS = 3 * 60 * 1000;
const MAX_RELEASE_NOTES_CHARS = 24_000;
const INSTALL_STATUS_FILE = "update-install.json";
const UPDATES_STAGING_DIR = "updates";
const MAC_UPDATER_LABEL = "com.b4work.updater";
const MAC_DAEMON_LABEL = "com.b4work.daemon";
const SYSTEMD_DAEMON_UNIT = "b4work.service";
const LAUNCHD_BOOTOUT_POLL_LIMIT = 100;
const LAUNCHD_BOOTOUT_POLL_INTERVAL_MS = 100;

export interface GithubReleaseInfo {
  tagName: string;
  htmlUrl: string;
  publishedAt: string | null;
  body: string;
  draft: boolean;
  prerelease: boolean;
  hasTarballAsset: boolean;
}

export type ReleaseFetchResult =
  | { kind: "ok"; release: GithubReleaseInfo }
  | { kind: "not_found" }
  | { kind: "rate_limited" }
  | { kind: "error"; message: string };

export type LatestReleaseFetcher = (
  repository: string,
  signal?: AbortSignal,
) => Promise<ReleaseFetchResult>;

export type ReleaseTarballDownloader = (params: {
  repository: string;
  tag: string;
  onProgress: (percent: number | null) => void;
  signal?: AbortSignal;
}) => Promise<Buffer>;

export interface DetachedInstallerParams {
  releaseDir: string;
  stagingDir: string;
  statusFilePath: string;
  dataDir: string;
  fromVersion: string;
  targetVersion: string;
}

export type DetachedInstallerLauncher = (params: DetachedInstallerParams) => Promise<void> | void;

export interface SelfInstallSupport {
  supported: boolean;
  reason: string | null;
}

export interface UpdateCheckerOptions {
  /** Override current version for tests. */
  currentVersion?: string;
  /** Override path to CHANGELOG.md for tests. */
  changelogPath?: string;
  /** Override detected release repository (null disables auto-detection from git/manifest). */
  defaultRepository?: { repository: string; source: "package" | "git" } | null;
  /** Injectable release fetcher so unit and E2E tests stay completely offline. */
  fetchLatestRelease?: LatestReleaseFetcher;
  /** Override whether 1-click self-install is eligible in this process. */
  selfInstallSupport?: SelfInstallSupport;
  /** Override data directory used for update staging and install handoff state. */
  dataDir?: string | null;
  /** Injectable release tarball downloader so tests never touch the network. */
  downloadReleaseTarball?: ReleaseTarballDownloader;
  /** Injectable detached installer launcher so tests never restart the host daemon. */
  launchInstaller?: DetachedInstallerLauncher;
  /** Aborted when the daemon shuts down. */
  shutdownSignal?: AbortSignal;
}

export interface UpdateChecker {
  getChangelog(): ChangelogEntry[];
  getStatus(): UpdateStatus;
  checkNow(signal?: AbortSignal): Promise<UpdateStatus>;
  updateSettings(patch: UpdateSettingsPatch, options?: MutationOptions): UpdateStatus;
  installUpdate(signal?: AbortSignal): Promise<UpdateStatus>;
  start(): void;
}

interface PersistedInstallStatus {
  phase: "installing" | "restarting" | "succeeded" | "failed";
  fromVersion: string;
  targetVersion: string;
  error: string | null;
  updatedAt: string;
}

interface ActiveInstallProgress {
  phase: Exclude<UpdateInstallPhase, "idle">;
  targetVersion: string;
  progressPercent: number | null;
  error: string | null;
  updatedAt: string;
}

function parseGithubReleasePayload(raw: unknown): GithubReleaseInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const tagName = typeof obj.tag_name === "string" ? obj.tag_name.trim() : "";
  const htmlUrl = typeof obj.html_url === "string" ? obj.html_url.trim() : "";
  if (!tagName || !htmlUrl.startsWith("https://github.com/")) return null;
  const assets = Array.isArray(obj.assets) ? obj.assets : [];
  const hasTarballAsset = assets.some(
    (asset) =>
      asset &&
      typeof asset === "object" &&
      (asset as Record<string, unknown>).name === "b4work.tgz",
  );
  return {
    tagName,
    htmlUrl,
    publishedAt: typeof obj.published_at === "string" ? obj.published_at : null,
    body: typeof obj.body === "string" ? obj.body : "",
    draft: obj.draft === true,
    prerelease: obj.prerelease === true,
    hasTarballAsset,
  };
}

async function fetchViaGhCli(
  repository: string,
  signal?: AbortSignal,
): Promise<ReleaseFetchResult | null> {
  try {
    const { stdout } = await execFileAsync("gh", ["api", `repos/${repository}/releases/latest`], {
      timeout: FETCH_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      signal,
    });
    const parsed = parseGithubReleasePayload(JSON.parse(stdout));
    return parsed ? { kind: "ok", release: parsed } : { kind: "not_found" };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return null;
    const stderr = String((err as { stderr?: unknown } | undefined)?.stderr ?? "");
    if (/\b404\b|not found/i.test(stderr)) return { kind: "not_found" };
    return null;
  }
}

export async function defaultFetchLatestRelease(
  repository: string,
  signal?: AbortSignal,
): Promise<ReleaseFetchResult> {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `B4Work/${B4WORK_VERSION}`,
      },
      signal: combined,
    });
  } catch {
    return {
      kind: "error",
      message: "Could not reach GitHub. Check your internet connection and try again.",
    };
  }

  if (response.status === 404) {
    // GitHub returns 404 for both private repositories and repositories without published releases.
    const viaGh = await fetchViaGhCli(repository, signal);
    if (viaGh) return viaGh;
    return { kind: "not_found" };
  }
  if (response.status === 403 || response.status === 429) {
    return { kind: "rate_limited" };
  }
  if (!response.ok) {
    return {
      kind: "error",
      message: `GitHub answered with HTTP ${response.status}. Try again later.`,
    };
  }

  try {
    const parsed = parseGithubReleasePayload(await response.json());
    return parsed ? { kind: "ok", release: parsed } : { kind: "not_found" };
  } catch {
    return { kind: "error", message: "GitHub returned an unexpected response." };
  }
}

async function downloadTarballViaGhCli(
  repository: string,
  tag: string,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  const tempDir = mkdtempSync(join(tmpdir(), "b4work-gh-dl-"));
  try {
    await execFileAsync(
      "gh",
      [
        "release",
        "download",
        tag,
        "--repo",
        repository,
        "--pattern",
        "b4work.tgz",
        "--dir",
        tempDir,
        "--clobber",
      ],
      {
        timeout: DOWNLOAD_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        signal,
      },
    );
    const file = join(tempDir, "b4work.tgz");
    if (!existsSync(file)) return null;
    const size = statSync(file).size;
    if (size <= 0 || size > MAX_TARBALL_COMPRESSED_BYTES) {
      throw new Error("Downloaded release package is larger than expected.");
    }
    return readFileSync(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return null;
    if (err instanceof Error && err.message.includes("larger than expected")) throw err;
    return null;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export async function defaultDownloadReleaseTarball(params: {
  repository: string;
  tag: string;
  onProgress: (percent: number | null) => void;
  signal?: AbortSignal;
}): Promise<Buffer> {
  const { repository, tag, onProgress, signal } = params;
  if (!normalizeGithubRepo(repository) || !parseSemver(tag) || tag.startsWith("-")) {
    throw new Error("Invalid release target.");
  }
  const url = `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/b4work.tgz`;
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "User-Agent": `B4Work/${B4WORK_VERSION}` },
      redirect: "follow",
      signal: combined,
    });
  } catch {
    throw new Error(
      "Could not download the release from GitHub. Check your connection and try again.",
    );
  }

  if (response.status === 404) {
    const viaGh = await downloadTarballViaGhCli(repository, tag, combined);
    if (viaGh) {
      onProgress(100);
      return viaGh;
    }
    throw new Error("Could not find b4work.tgz on that release.");
  }
  if (!response.ok) {
    throw new Error(`Download failed with HTTP ${response.status}. Try again later.`);
  }
  if (response.url && !response.url.startsWith("https://")) {
    throw new Error("Refused to download a release over an insecure connection.");
  }

  const contentLengthRaw = response.headers.get("content-length");
  const contentLength = contentLengthRaw ? Number.parseInt(contentLengthRaw, 10) : Number.NaN;
  const hasKnownLength = Number.isFinite(contentLength) && contentLength > 0;
  if (hasKnownLength && contentLength > MAX_TARBALL_COMPRESSED_BYTES) {
    throw new Error("Release download is larger than expected.");
  }

  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > MAX_TARBALL_COMPRESSED_BYTES) {
      throw new Error("Release download is larger than expected.");
    }
    onProgress(100);
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > MAX_TARBALL_COMPRESSED_BYTES) {
        await reader.cancel();
        throw new Error("Release download exceeded the maximum allowed size.");
      }
      chunks.push(Buffer.from(value));
      if (hasKnownLength) {
        onProgress(Math.min(99, Math.round((received / contentLength) * 100)));
      } else {
        onProgress(null);
      }
    }
  } finally {
    reader.releaseLock();
  }
  onProgress(100);
  return Buffer.concat(chunks, received);
}

const DETACHED_RUNNER_SCRIPT = `import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const job = JSON.parse(readFileSync(process.argv[2], "utf8"));

function writeStatus(patch) {
  try {
    writeFileSync(
      job.statusFilePath,
      JSON.stringify({ ...patch, updatedAt: new Date().toISOString() }, null, 2) + "\\n",
      { mode: 0o600 },
    );
  } catch {
    // Ignore if dataDir is temporarily unavailable
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readLock(lockPath) {
  let stat;
  try {
    stat = lstatSync(lockPath);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  if (stat.isSymbolicLink()) return { symlink: true, mtimeMs: stat.mtimeMs, info: null };
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
    const pid = Number(parsed?.pid);
    const token = typeof parsed?.token === "string" ? parsed.token.trim() : "";
    const startedAt = typeof parsed?.startedAt === "string" ? parsed.startedAt.trim() : "";
    return {
      symlink: false,
      mtimeMs: stat.mtimeMs,
      info: Number.isInteger(pid) && pid > 0 && token && startedAt ? { pid, token, startedAt } : null,
    };
  } catch {
    return { symlink: false, mtimeMs: stat.mtimeMs, info: null };
  }
}

function isStaleLock(snap, staleMs) {
  if (snap.symlink) return false;
  const now = Date.now();
  if (!snap.info) return now - snap.mtimeMs > Math.min(5_000, staleMs);
  const startedMs = Date.parse(snap.info.startedAt);
  const ageMs = Number.isFinite(startedMs) ? now - startedMs : now - snap.mtimeMs;
  return ageMs > staleMs || !isPidAlive(snap.info.pid);
}

function acquireLock(lockPath, staleMs) {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const token = randomUUID();
    try {
      const fd = openSync(lockPath, flags, 0o600);
      try {
        writeFileSync(
          fd,
          JSON.stringify(
            { pid: process.pid, token, startedAt: new Date().toISOString(), source: "app-update" },
            null,
            2,
          ) + "\\n",
          "utf8",
        );
      } catch (writeErr) {
        try {
          rmSync(lockPath, { force: true });
        } catch {
          // Best-effort cleanup
        }
        throw writeErr;
      } finally {
        closeSync(fd);
      }
      return token;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const existing = readLock(lockPath);
      if (!existing) continue;
      if (!isStaleLock(existing, staleMs)) return null;
      const reclaimPath = lockPath + ".reclaim";
      try {
        const rfd = openSync(reclaimPath, flags, 0o600);
        try {
          closeSync(rfd);
          const reRead = readLock(lockPath);
          if (reRead && isStaleLock(reRead, staleMs)) rmSync(lockPath, { force: true });
        } finally {
          rmSync(reclaimPath, { force: true });
        }
      } catch (reclaimErr) {
        if (reclaimErr?.code === "EEXIST") {
          try {
            const rstat = lstatSync(reclaimPath);
            if (!rstat.isSymbolicLink() && Date.now() - rstat.mtimeMs > 10_000) {
              rmSync(reclaimPath, { force: true });
            }
          } catch {
            // Ignore concurrent cleanup
          }
        }
      }
    }
  }
  return null;
}

function releaseLock(lockPath, token) {
  try {
    const snap = readLock(lockPath);
    if (snap?.info?.token === token) rmSync(lockPath, { force: true });
  } catch {
    // Best-effort cleanup
  }
}

const lockPath = job.lockPath;
const lockStaleMs = job.lockStaleMs ?? 300_000;
let lockToken = null;
try {
  lockToken = lockPath ? acquireLock(lockPath, lockStaleMs) : null;
  if (lockPath && !lockToken) {
    writeStatus({
      phase: "failed",
      fromVersion: job.fromVersion,
      targetVersion: job.targetVersion,
      error: ${JSON.stringify(INSTALL_LOCK_BUSY_MESSAGE)},
    });
  } else {
    // Allow the daemon to finish answering the status poll that shows "restarting".
    await sleep(300);

    const env = { ...process.env };
    delete env.B4WORK_DB_PATH;
    delete env.B4WORK_PORT;
    if (lockToken) env[${JSON.stringify(INSTALL_LOCK_TOKEN_ENV)}] = lockToken;

    const result = spawnSync(job.nodePath, [job.cliPath, "install", "--no-open"], {
      encoding: "utf8",
      env,
      windowsHide: true,
      timeout: 120_000,
    });

    if (result.status === 0) {
      writeStatus({
        phase: "succeeded",
        fromVersion: job.fromVersion,
        targetVersion: job.targetVersion,
        error: null,
      });
    } else {
      const raw = (result.stderr || result.stdout || result.error?.message || "")
        .trim()
        .replace(/^Error:\\s*/i, "");
      writeStatus({
        phase: "failed",
        fromVersion: job.fromVersion,
        targetVersion: job.targetVersion,
        error:
          raw.slice(0, 1000) ||
          "Update failed (exit code " + String(result.status ?? "unknown") + "). Your previous version is still running.",
      });
    }
  }
} finally {
  try {
    rmSync(job.stagingDir, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Cleaned up before the next update
  }
  if (lockPath && lockToken) releaseLock(lockPath, lockToken);
}

if (job.launchdTarget) {
  try {
    const cleaner = spawn("launchctl", ["bootout", job.launchdTarget], {
      detached: true,
      stdio: "ignore",
    });
    cleaner.unref();
  } catch {
    // Best-effort cleanup of the transient launchd job
  }
}
`;

function xmlEscape(value: string): string {
  return value.replace(/[&<>]/g, (sign) => `&#${sign.charCodeAt(0)};`);
}

export interface LaunchCommandResult {
  status: number | null;
  stdout?: string;
  stderr?: string;
  error?: Error;
}

export interface LaunchInstallerRuntime {
  platform?: NodeJS.Platform;
  uid?: number;
  home?: string;
  env?: NodeJS.ProcessEnv;
  nodePath?: string;
  existsSync?: (path: string) => boolean;
  run?: (command: string, args: string[]) => LaunchCommandResult;
  spawnDetached?: (command: string, args: string[]) => void;
  sleep?: (ms: number) => Promise<void>;
  bootoutPollLimit?: number;
  bootoutPollIntervalMs?: number;
}

/**
 * Spawns the installer outside the daemon's own process group / launchd job / systemd cgroup so
 * stopping the old daemon during `b4work install` never terminates the updater itself.
 */
export async function defaultLaunchInstaller(
  params: DetachedInstallerParams,
  runtime: LaunchInstallerRuntime = {},
): Promise<void> {
  const platform = runtime.platform ?? process.platform;
  const env = runtime.env ?? process.env;
  const home = runtime.home ?? homedir();
  const existsFn = runtime.existsSync ?? existsSync;
  const sleepFn = runtime.sleep ?? sleep;
  const run =
    runtime.run ??
    ((command: string, args: string[]): LaunchCommandResult =>
      spawnSync(command, args, { encoding: "utf8", windowsHide: true }));
  const spawnDetached =
    runtime.spawnDetached ??
    ((command: string, args: string[]) => {
      const child = spawn(command, args, {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
    });

  const nodePath = runtime.nodePath ?? lastingNodePath(process.execPath);
  const cliPath = join(params.releaseDir, "b4work.mjs");
  const runnerPath = join(params.stagingDir, "run-install.mjs");
  const jobPath = join(params.stagingDir, "install-job.json");
  const domain = platform === "darwin" ? `gui/${runtime.uid ?? userInfo().uid}` : null;
  const launchdTarget = domain ? `${domain}/${MAC_UPDATER_LABEL}` : null;

  writeFileSync(runnerPath, DETACHED_RUNNER_SCRIPT, { mode: 0o700 });
  writeFileSync(
    jobPath,
    `${JSON.stringify(
      {
        nodePath,
        cliPath,
        stagingDir: params.stagingDir,
        statusFilePath: params.statusFilePath,
        lockPath: installLockPath(params.dataDir),
        lockStaleMs: DEFAULT_STALE_INSTALL_LOCK_MS,
        fromVersion: params.fromVersion,
        targetVersion: params.targetVersion,
        launchdTarget,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  if (platform === "darwin" && domain && launchdTarget) {
    const plistPath = join(params.stagingDir, `${MAC_UPDATER_LABEL}.plist`);
    const logPath = join(params.dataDir, "update-install.log");
    const envPath = env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin";
    writeFileSync(
      plistPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(MAC_UPDATER_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodePath)}</string>
    <string>${xmlEscape(runnerPath)}</string>
    <string>${xmlEscape(jobPath)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xmlEscape(envPath)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>LaunchOnlyOnce</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`,
      { mode: 0o600 },
    );

    run("launchctl", ["bootout", launchdTarget]);
    const pollLimit = runtime.bootoutPollLimit ?? LAUNCHD_BOOTOUT_POLL_LIMIT;
    const pollIntervalMs = runtime.bootoutPollIntervalMs ?? LAUNCHD_BOOTOUT_POLL_INTERVAL_MS;
    // Wait until launchd finishes unloading any previous updater job before bootstrapping again.
    const isLoaded = () => run("launchctl", ["print", launchdTarget]).status === 0;
    for (let i = 0; i < pollLimit && isLoaded(); i += 1) {
      await sleepFn(pollIntervalMs);
    }

    const boot = run("launchctl", ["bootstrap", domain, plistPath]);
    if (boot.status === 0) return;

    const daemonPlist = join(home, "Library/LaunchAgents", `${MAC_DAEMON_LABEL}.plist`);
    const isLaunchdManaged =
      env.XPC_SERVICE_NAME === MAC_DAEMON_LABEL ||
      run("launchctl", ["print", `${domain}/${MAC_DAEMON_LABEL}`]).status === 0 ||
      existsFn(daemonPlist);
    if (isLaunchdManaged) {
      const detail = (boot.stderr || boot.stdout || boot.error?.message || "").trim();
      throw new Error(
        `Could not start the macOS background updater (${detail || `launchctl bootstrap exited with code ${boot.status ?? "unknown"}`}). Your current version is still running. Run \`b4work update\` in a terminal to update instead.`,
      );
    }
  }

  if (platform === "linux") {
    const unit = `b4work-updater-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const runResult = run("systemd-run", [
      "--user",
      `--unit=${unit}`,
      "--collect",
      "--no-block",
      "--",
      nodePath,
      runnerPath,
      jobPath,
    ]);
    if (runResult.status === 0) return;

    const systemdUnitFile = join(home, ".config/systemd/user", SYSTEMD_DAEMON_UNIT);
    const hasUserSystemd = run("systemctl", ["--user", "show-environment"]).status === 0;
    const isSystemdManaged =
      Boolean(env.INVOCATION_ID) ||
      (hasUserSystemd &&
        (run("systemctl", ["--user", "is-active", "--quiet", SYSTEMD_DAEMON_UNIT]).status === 0 ||
          existsFn(systemdUnitFile)));
    if (isSystemdManaged) {
      const detail = (
        runResult.stderr ||
        runResult.stdout ||
        runResult.error?.message ||
        ""
      ).trim();
      throw new Error(
        `Could not start the Linux background updater outside systemd (${detail || `systemd-run exited with code ${runResult.status ?? "unknown"}`}). Your current version is still running. Run \`b4work update\` in a terminal to update instead.`,
      );
    }
  }

  spawnDetached(nodePath, [runnerPath, jobPath]);
}

let cachedDefaultRepository: { repository: string; source: "package" | "git" } | null | undefined;

function detectDefaultRepositoryFromDisk(): {
  repository: string;
  source: "package" | "git";
} | null {
  if (RELEASE_MANIFEST_PATH && existsSync(RELEASE_MANIFEST_PATH)) {
    try {
      const manifest = JSON.parse(readFileSync(RELEASE_MANIFEST_PATH, "utf8")) as {
        repository?: unknown;
      };
      const raw =
        typeof manifest.repository === "string"
          ? manifest.repository
          : manifest.repository &&
              typeof manifest.repository === "object" &&
              typeof (manifest.repository as { url?: unknown }).url === "string"
            ? (manifest.repository as { url: string }).url
            : null;
      const normalized = raw ? normalizeGithubRepo(raw) : null;
      if (normalized) return { repository: normalized, source: "package" };
    } catch {
      // Malformed manifest; fall through
    }
  }
  if (RELEASE_DIR === null) {
    try {
      const repoRoot = dirname(CHANGELOG_PATH);
      if (existsSync(`${repoRoot}/.git`)) {
        const remote = execFileSync("git", ["remote", "get-url", "origin"], {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: 2000,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        const normalized = normalizeGithubRepo(remote);
        if (normalized) return { repository: normalized, source: "git" };
      }
    } catch {
      // Not a git checkout or no origin remote
    }
  }
  return null;
}

/** Detects the default GitHub `owner/repo` from `B4WORK_UPDATE_REPO`, the release manifest, or git. */
export function detectDefaultRepository(): {
  repository: string;
  source: "package" | "git";
} | null {
  const fromEnv = process.env.B4WORK_UPDATE_REPO;
  if (fromEnv) {
    const normalized = normalizeGithubRepo(fromEnv);
    if (normalized) return { repository: normalized, source: "package" };
  }
  if (cachedDefaultRepository === undefined) {
    cachedDefaultRepository = detectDefaultRepositoryFromDisk();
  }
  return cachedDefaultRepository;
}

/** Evaluates a raw GitHub Releases fetch result into a normalized update-check summary. */
export function evaluateReleaseFetch(
  result: ReleaseFetchResult,
  params: { currentVersion: string; repository: string; checkedAt: string },
): UpdateCheckCache {
  const { currentVersion, repository, checkedAt } = params;
  if (result.kind === "not_found") {
    return {
      state: "unavailable",
      currentVersion,
      repository,
      checkedAt,
      latestVersion: null,
      tag: null,
      releaseUrl: null,
      publishedAt: null,
      notesMd: null,
      installCommand: null,
      message: `No published releases found for ${repository} yet.`,
    };
  }
  if (result.kind === "rate_limited") {
    return {
      state: "error",
      currentVersion,
      repository,
      checkedAt,
      latestVersion: null,
      tag: null,
      releaseUrl: null,
      publishedAt: null,
      notesMd: null,
      installCommand: null,
      message: "GitHub rate limit reached. Try again later.",
    };
  }
  if (result.kind === "error") {
    return {
      state: "error",
      currentVersion,
      repository,
      checkedAt,
      latestVersion: null,
      tag: null,
      releaseUrl: null,
      publishedAt: null,
      notesMd: null,
      installCommand: null,
      message: result.message,
    };
  }
  const { release } = result;
  const semver = parseSemver(release.tagName);
  if (release.draft || release.prerelease || !semver || semver.prerelease !== null) {
    return {
      state: "unavailable",
      currentVersion,
      repository,
      checkedAt,
      latestVersion: null,
      tag: null,
      releaseUrl: null,
      publishedAt: null,
      notesMd: null,
      installCommand: null,
      message: `No stable release found for ${repository} yet.`,
    };
  }
  const latestVersion = `${semver.major}.${semver.minor}.${semver.patch}`;
  const newer = isNewerVersion(latestVersion, currentVersion);
  const notesTrimmed = release.body.trim();
  const notesMd =
    notesTrimmed.length > MAX_RELEASE_NOTES_CHARS
      ? `${notesTrimmed.slice(0, MAX_RELEASE_NOTES_CHARS)}…`
      : notesTrimmed || null;
  const installCommand =
    newer && release.hasTarballAsset
      ? `npx --yes https://github.com/${repository}/releases/download/${encodeURIComponent(release.tagName)}/b4work.tgz install`
      : null;
  return {
    state: newer ? "update_available" : "up_to_date",
    currentVersion,
    repository,
    checkedAt,
    latestVersion,
    tag: release.tagName,
    releaseUrl: release.htmlUrl,
    publishedAt: release.publishedAt,
    notesMd,
    installCommand,
    message: null,
  };
}

function detectSelfInstallSupport(dbPath: string): SelfInstallSupport {
  if (RELEASE_DIR === null) {
    return {
      supported: false,
      reason:
        "In-app updates run in the installed app. From a source checkout, run pnpm install:app.",
    };
  }
  if (!isUsualDbPath(dbPath)) {
    return {
      supported: false,
      reason: "In-app updates only apply to the default installed B4Work folder.",
    };
  }
  return { supported: true, reason: null };
}

function removeFileQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Ignore best-effort cleanup errors
  }
}

function cleanupOldStagingDirs(
  stagingRoot: string,
  options: { dataDir?: string | null; maxAgeMs?: number; skipLockCheck?: boolean } = {},
): void {
  if (!existsSync(stagingRoot)) return;
  if (!options.skipLockCheck && options.dataDir && isInstallLocked(options.dataDir)) {
    return;
  }
  const maxAgeMs = options.maxAgeMs ?? STALE_INSTALL_MS;
  const now = Date.now();
  try {
    for (const entry of readdirSync(stagingRoot)) {
      const fullPath = join(stagingRoot, entry);
      try {
        const stat = lstatSync(fullPath);
        if (now - stat.mtimeMs < maxAgeMs) continue;
        rmSync(fullPath, { recursive: true, force: true });
      } catch {
        // Ignore entry-level race or permission error
      }
    }
  } catch {
    // Ignore best-effort cleanup errors
  }
}

export function createUpdateChecker(
  core: B4WorkCore,
  options: UpdateCheckerOptions = {},
): UpdateChecker {
  const currentVersion = options.currentVersion ?? B4WORK_VERSION;
  const changelogPath = options.changelogPath ?? CHANGELOG_PATH;
  const fetcher = options.fetchLatestRelease ?? defaultFetchLatestRelease;
  const downloader = options.downloadReleaseTarball ?? defaultDownloadReleaseTarball;
  const launchInstaller = options.launchInstaller ?? defaultLaunchInstaller;
  const detectedDefault =
    options.defaultRepository !== undefined ? options.defaultRepository : detectDefaultRepository();
  const selfInstallSupport = options.selfInstallSupport ?? detectSelfInstallSupport(core.dbPath);
  const dataDir =
    options.dataDir !== undefined
      ? options.dataDir
      : core.dbPath === ":memory:"
        ? null
        : dirname(resolve(core.dbPath));
  const statusFilePath = dataDir ? join(dataDir, INSTALL_STATUS_FILE) : null;
  const stagingRoot = dataDir ? join(dataDir, UPDATES_STAGING_DIR) : null;

  let cachedChangelog: { mtimeMs: number; entries: ChangelogEntry[] } | null = null;
  let inFlightCheck: Promise<UpdateStatus> | null = null;
  let activeInstall: ActiveInstallProgress | null = null;
  let installInFlight = false;

  function writePersistedInstallStatus(status: PersistedInstallStatus): void {
    if (!statusFilePath) return;
    try {
      mkdirSync(dirname(statusFilePath), { recursive: true, mode: 0o700 });
      writeFileSync(statusFilePath, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
    } catch {
      // Best-effort status persistence
    }
  }

  function clearPersistedInstallStatus(): void {
    if (statusFilePath) removeFileQuietly(statusFilePath);
  }

  function readPersistedInstallStatus(): ActiveInstallProgress | null {
    if (!statusFilePath || !existsSync(statusFilePath)) return null;
    try {
      const raw = JSON.parse(
        readFileSync(statusFilePath, "utf8"),
      ) as Partial<PersistedInstallStatus>;
      if (
        !raw ||
        typeof raw.phase !== "string" ||
        typeof raw.fromVersion !== "string" ||
        typeof raw.targetVersion !== "string" ||
        typeof raw.updatedAt !== "string"
      ) {
        clearPersistedInstallStatus();
        return null;
      }
      if (
        raw.phase === "succeeded" ||
        currentVersion === raw.targetVersion ||
        isNewerVersion(currentVersion, raw.targetVersion)
      ) {
        clearPersistedInstallStatus();
        return null;
      }
      if (raw.phase === "failed") {
        if (currentVersion !== raw.fromVersion) {
          clearPersistedInstallStatus();
          return null;
        }
        return {
          phase: "failed",
          targetVersion: raw.targetVersion,
          progressPercent: null,
          error:
            typeof raw.error === "string" && raw.error.trim()
              ? raw.error
              : "Update failed. Your previous version is still running.",
          updatedAt: raw.updatedAt,
        };
      }
      if (raw.phase === "installing" || raw.phase === "restarting") {
        const elapsed = Date.now() - Date.parse(raw.updatedAt);
        if (!Number.isFinite(elapsed) || elapsed > STALE_INSTALL_MS) {
          return {
            phase: "failed",
            targetVersion: raw.targetVersion,
            progressPercent: null,
            error: "The previous update did not finish. Your previous version is still running.",
            updatedAt: raw.updatedAt,
          };
        }
        return {
          phase: raw.phase,
          targetVersion: raw.targetVersion,
          progressPercent: null,
          error: null,
          updatedAt: raw.updatedAt,
        };
      }
      clearPersistedInstallStatus();
      return null;
    } catch {
      clearPersistedInstallStatus();
      return null;
    }
  }

  function resolveRepository(): {
    repository: string | null;
    source: UpdateStatus["repositorySource"];
  } {
    const settings = getUpdateSettings(core);
    if (settings.repository) {
      return { repository: settings.repository, source: "setting" };
    }
    if (detectedDefault) {
      return { repository: detectedDefault.repository, source: detectedDefault.source };
    }
    return { repository: null, source: null };
  }

  function resolveInstallSupport(params: {
    repositorySource: UpdateStatus["repositorySource"];
    state: UpdateStatus["state"];
    installCommand: string | null;
  }): SelfInstallSupport {
    if (!selfInstallSupport.supported) return selfInstallSupport;
    if (!dataDir) {
      return {
        supported: false,
        reason: "In-app updates require a local data folder.",
      };
    }
    if (params.repositorySource !== "package") {
      return {
        supported: false,
        reason:
          params.repositorySource === "setting"
            ? "One-click updates only install from B4Work's built-in release source. Use the terminal command below for a custom repository."
            : "This build does not have a trusted release repository configured.",
      };
    }
    if (params.state === "update_available" && !params.installCommand) {
      return {
        supported: false,
        reason: "This release does not include an installable package (b4work.tgz).",
      };
    }
    return { supported: true, reason: null };
  }

  function isInstallActive(): boolean {
    if (installInFlight) return true;
    const live = activeInstall ?? readPersistedInstallStatus();
    return (
      live?.phase === "downloading" ||
      live?.phase === "extracting" ||
      live?.phase === "installing" ||
      live?.phase === "restarting"
    );
  }

  function buildInstallState(params: {
    repositorySource: UpdateStatus["repositorySource"];
    state: UpdateStatus["state"];
    installCommand: string | null;
  }): UpdateInstallState {
    const support = resolveInstallSupport(params);
    const live = activeInstall ?? readPersistedInstallStatus();
    if (!live) {
      return {
        supported: support.supported,
        unsupportedReason: support.reason,
        phase: "idle",
        targetVersion: null,
        progressPercent: null,
        error: null,
        updatedAt: null,
      };
    }
    return {
      supported: support.supported,
      unsupportedReason: support.reason,
      phase: live.phase,
      targetVersion: live.targetVersion,
      progressPercent: live.progressPercent,
      error: live.error,
      updatedAt: live.updatedAt,
    };
  }

  function getChangelog(): ChangelogEntry[] {
    try {
      const stat = statSync(changelogPath);
      if (cachedChangelog && cachedChangelog.mtimeMs === stat.mtimeMs) {
        return cachedChangelog.entries;
      }
      const entries = parseChangelog(readFileSync(changelogPath, "utf8"));
      cachedChangelog = { mtimeMs: stat.mtimeMs, entries };
      return entries;
    } catch {
      return [];
    }
  }

  function getStatus(): UpdateStatus {
    const settings = getUpdateSettings(core);
    const { repository, source } = resolveRepository();
    const baseWithoutInstall = {
      state: "idle" as UpdateStatus["state"],
      currentVersion,
      repository,
      repositorySource: source,
      autoCheck: settings.autoCheck,
      checkedAt: null as string | null,
      latestVersion: null as string | null,
      tag: null as string | null,
      releaseUrl: null as string | null,
      publishedAt: null as string | null,
      notesMd: null as string | null,
      installCommand: null as string | null,
      message: null as string | null,
    };

    if (!repository) {
      return {
        ...baseWithoutInstall,
        install: buildInstallState({
          repositorySource: source,
          state: "idle",
          installCommand: null,
        }),
      };
    }

    const cached = getUpdateCache(core);
    if (!cached || cached.repository !== repository || cached.currentVersion !== currentVersion) {
      return {
        ...baseWithoutInstall,
        install: buildInstallState({
          repositorySource: source,
          state: "idle",
          installCommand: null,
        }),
      };
    }

    // Re-evaluate upgrade status against currentVersion in case the cache had stale state
    const isUpgrade =
      cached.state === "update_available" &&
      cached.latestVersion !== null &&
      isNewerVersion(cached.latestVersion, currentVersion);
    const resolvedState =
      cached.state === "update_available" && !isUpgrade ? "up_to_date" : cached.state;
    const resolvedInstallCommand = isUpgrade ? cached.installCommand : null;

    return {
      ...baseWithoutInstall,
      state: resolvedState,
      checkedAt: cached.checkedAt,
      latestVersion: cached.latestVersion,
      tag: cached.tag,
      releaseUrl: cached.releaseUrl,
      publishedAt: cached.publishedAt,
      notesMd: cached.notesMd,
      installCommand: resolvedInstallCommand,
      message: cached.message,
      install: buildInstallState({
        repositorySource: source,
        state: resolvedState,
        installCommand: resolvedInstallCommand,
      }),
    };
  }

  async function runCheck(signal?: AbortSignal): Promise<UpdateStatus> {
    const settings = getUpdateSettings(core);
    const { repository, source } = resolveRepository();
    const checkedAt = core.nowIso();

    if (!repository) {
      return {
        state: "unavailable",
        currentVersion,
        repository: null,
        repositorySource: null,
        autoCheck: settings.autoCheck,
        checkedAt,
        latestVersion: null,
        tag: null,
        releaseUrl: null,
        publishedAt: null,
        notesMd: null,
        installCommand: null,
        message: "Enter a GitHub repository (owner/repo) to check for releases.",
        install: buildInstallState({
          repositorySource: null,
          state: "unavailable",
          installCommand: null,
        }),
      };
    }

    const result = await fetcher(repository, signal);
    const cache = evaluateReleaseFetch(result, { currentVersion, repository, checkedAt });

    saveUpdateCache(core, cache);
    if (cache.state !== "update_available" && !isInstallActive()) {
      if (activeInstall?.phase === "failed") activeInstall = null;
      clearPersistedInstallStatus();
    }
    return {
      ...cache,
      repositorySource: source,
      autoCheck: getUpdateSettings(core).autoCheck,
      install: buildInstallState({
        repositorySource: source,
        state: cache.state,
        installCommand: cache.installCommand,
      }),
    };
  }

  function checkNow(signal?: AbortSignal): Promise<UpdateStatus> {
    if (!inFlightCheck) {
      inFlightCheck = runCheck(signal).finally(() => {
        inFlightCheck = null;
      });
    }
    return inFlightCheck;
  }

  function updateSettings(patch: UpdateSettingsPatch, opts?: MutationOptions): UpdateStatus {
    updateUpdateSettings(core, patch, opts);
    if (!isInstallActive() && activeInstall?.phase === "failed") {
      activeInstall = null;
      clearPersistedInstallStatus();
    }
    return getStatus();
  }

  async function installUpdate(signal?: AbortSignal): Promise<UpdateStatus> {
    if (installInFlight) {
      throw new B4WorkError("CONFLICT", "An update is already in progress.");
    }
    const current = getStatus();
    if (
      current.install.phase === "downloading" ||
      current.install.phase === "extracting" ||
      current.install.phase === "installing" ||
      current.install.phase === "restarting" ||
      (dataDir !== null && isInstallLocked(dataDir))
    ) {
      throw new B4WorkError("CONFLICT", "An update is already in progress.");
    }

    // Set synchronously BEFORE any `await` so concurrent requests cannot both pass the guard.
    installInFlight = true;
    let handedOffToBackground = false;
    try {
      const baseSupport = resolveInstallSupport({
        repositorySource: current.repositorySource,
        state: "idle",
        installCommand: null,
      });
      if (!baseSupport.supported) {
        throw new B4WorkError(
          "VALIDATION",
          baseSupport.reason ?? "In-app updates are not available here.",
        );
      }

      const status =
        current.state === "update_available" && current.latestVersion && current.tag
          ? current
          : await checkNow(signal);

      if (
        status.state !== "update_available" ||
        !status.latestVersion ||
        !status.tag ||
        !status.repository
      ) {
        throw new B4WorkError(
          "VALIDATION",
          status.state === "up_to_date"
            ? "B4Work is already up to date."
            : (status.message ?? "No newer release is available to install."),
        );
      }

      const finalSupport = resolveInstallSupport({
        repositorySource: status.repositorySource,
        state: status.state,
        installCommand: status.installCommand,
      });
      if (!finalSupport.supported || !dataDir || !statusFilePath || !stagingRoot) {
        throw new B4WorkError(
          "VALIDATION",
          finalSupport.reason ?? "In-app updates are not available for this release.",
        );
      }

      const lock = acquireInstallLock(dataDir, { source: "app-update" });
      if (!lock) {
        throw new B4WorkError("CONFLICT", "An update is already in progress.");
      }

      const repository = status.repository;
      const tag = status.tag;
      const targetVersion = status.latestVersion;

      clearPersistedInstallStatus();
      activeInstall = {
        phase: "downloading",
        targetVersion,
        progressPercent: 0,
        error: null,
        updatedAt: core.nowIso(),
      };

      handedOffToBackground = true;
      void (async () => {
        let stagingDir: string | null = null;
        let lockHeld = true;
        const releaseLock = () => {
          if (!lockHeld) return;
          lockHeld = false;
          lock.release();
        };
        try {
          cleanupOldStagingDirs(stagingRoot, {
            dataDir,
            maxAgeMs: STALE_INSTALL_MS,
            skipLockCheck: true,
          });
          const tarball = await downloader({
            repository,
            tag,
            signal,
            onProgress: (percent) => {
              if (activeInstall?.phase !== "downloading") return;
              activeInstall = {
                ...activeInstall,
                progressPercent: percent,
                updatedAt: core.nowIso(),
              };
            },
          });

          activeInstall = {
            phase: "extracting",
            targetVersion,
            progressPercent: null,
            error: null,
            updatedAt: core.nowIso(),
          };
          mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
          stagingDir = join(stagingRoot, `v${targetVersion}-${randomUUID().slice(0, 8)}`);
          const extracted = extractReleaseTarball(tarball, stagingDir, targetVersion);

          activeInstall = {
            phase: "installing",
            targetVersion,
            progressPercent: null,
            error: null,
            updatedAt: core.nowIso(),
          };
          writePersistedInstallStatus({
            phase: "restarting",
            fromVersion: currentVersion,
            targetVersion,
            error: null,
            updatedAt: core.nowIso(),
          });

          // Release the daemon's prep lock immediately before launching the external installer so
          // the detached runner / child `b4work install` can acquire `install.lock` with its own
          // PID (since `b4work install` will stop this daemon).
          releaseLock();

          await launchInstaller({
            releaseDir: extracted.releaseDir,
            stagingDir,
            statusFilePath,
            dataDir,
            fromVersion: currentVersion,
            targetVersion,
          });

          // Once handed off, the external installer owns `update-install.json` (which already holds
          // `phase: "restarting"`), so failures written by the helper surface even if this daemon
          // was never stopped.
          activeInstall = statusFilePath
            ? null
            : {
                phase: "restarting",
                targetVersion,
                progressPercent: null,
                error: null,
                updatedAt: core.nowIso(),
              };
        } catch (err) {
          const message =
            err instanceof Error && err.message.trim()
              ? err.message.trim()
              : "Update failed. Your previous version is still running.";
          if (stagingDir) {
            try {
              rmSync(stagingDir, { recursive: true, force: true });
            } catch {
              // Best-effort staging cleanup
            }
          }
          const now = core.nowIso();
          activeInstall = {
            phase: "failed",
            targetVersion,
            progressPercent: null,
            error: message,
            updatedAt: now,
          };
          writePersistedInstallStatus({
            phase: "failed",
            fromVersion: currentVersion,
            targetVersion,
            error: message,
            updatedAt: now,
          });
        } finally {
          releaseLock();
          installInFlight = false;
        }
      })();

      return getStatus();
    } finally {
      if (!handedOffToBackground) {
        installInFlight = false;
      }
    }
  }

  function checkIfDue(): void {
    if (options.shutdownSignal?.aborted) return;
    const status = getStatus();
    if (!status.autoCheck || !status.repository) return;
    if (status.checkedAt) {
      const elapsed = Date.now() - Date.parse(status.checkedAt);
      if (Number.isFinite(elapsed) && elapsed < AUTO_CHECK_INTERVAL_MS) return;
    }
    void checkNow(options.shutdownSignal).catch(() => {});
  }

  function start(): void {
    const signal = options.shutdownSignal;
    if (signal?.aborted) return;
    if (stagingRoot && !installInFlight) {
      const persisted = readPersistedInstallStatus();
      if (!persisted || persisted.phase === "failed") {
        cleanupOldStagingDirs(stagingRoot, { dataDir, maxAgeMs: STALE_INSTALL_MS });
      }
    }
    const initial = setTimeout(checkIfDue, AUTO_CHECK_INITIAL_DELAY_MS);
    initial.unref();
    const timer = setInterval(checkIfDue, AUTO_CHECK_POLL_MS);
    timer.unref();
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(initial);
        clearInterval(timer);
      },
      { once: true },
    );
  }

  return { getChangelog, getStatus, checkNow, updateSettings, installUpdate, start };
}
