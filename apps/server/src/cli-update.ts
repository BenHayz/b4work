import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { B4WORK_VERSION, normalizeGithubRepo } from "@b4work/contracts";
import { UPDATE_SETTINGS_KEY } from "@b4work/core";
import { type CliIo, createTerminalIo } from "./cliApi.ts";
import {
  acquireInstallLock,
  INSTALL_LOCK_BUSY_MESSAGE,
  INSTALL_LOCK_TOKEN_ENV,
  isInstallLocked,
} from "./installLock.ts";
import { isUsualDbPath, lastingNodePath, RELEASE_DIR, usualDbPath } from "./paths.ts";
import {
  defaultDownloadReleaseTarball,
  defaultFetchLatestRelease,
  detectDefaultRepository,
  evaluateReleaseFetch,
  type LatestReleaseFetcher,
  type ReleaseTarballDownloader,
} from "./updates.ts";
import { extractReleaseTarball } from "./updateTarball.ts";

const INSTALLER_TIMEOUT_MS = 120_000;
const INSTALLER_KILL_GRACE_MS = 30_000;
const POST_SIGKILL_SETTLE_MS = 2_000;

export interface CliUpdateInstallerParams {
  nodePath: string;
  cliPath: string;
  stagingDir: string;
  targetVersion: string;
  signal?: AbortSignal;
  /** Inherited install-lock token passed to the child `b4work install` process. */
  lockToken?: string;
  /** Override overall install timeout (ms); defaults to 120_000. */
  timeoutMs?: number;
  /** Override grace period (ms) between SIGTERM and SIGKILL; defaults to 30_000. */
  killGraceMs?: number;
}

export type CliUpdateInstaller = (
  params: CliUpdateInstallerParams,
) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface RunUpdateCommandOptions {
  dbPath: string;
  checkOnly?: boolean;
  json?: boolean;
  currentVersion?: string;
  releaseDir?: string | null;
  defaultRepository?: { repository: string; source: "package" | "git" } | null;
  customRepository?: string | null;
  home?: string;
  sudoUser?: string | undefined;
  fetchLatestRelease?: LatestReleaseFetcher;
  downloadReleaseTarball?: ReleaseTarballDownloader;
  runInstaller?: CliUpdateInstaller;
  signal?: AbortSignal;
  io?: CliIo;
}

/**
 * Reads any custom GitHub repository configured in *Settings → About* strictly read-only, never
 * creating, opening read-write, or migrating the SQLite database.
 */
function readCustomUpdateRepository(dbPath: string): string | null {
  if (!dbPath || dbPath === ":memory:" || !existsSync(dbPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000;");
    const row = db
      .prepare("SELECT value_json FROM app_state WHERE key = ?")
      .get(UPDATE_SETTINGS_KEY) as { value_json?: unknown } | undefined;
    if (typeof row?.value_json !== "string") return null;
    const parsed = JSON.parse(row.value_json) as { repository?: unknown };
    return typeof parsed?.repository === "string" ? normalizeGithubRepo(parsed.repository) : null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors
    }
  }
}

/** Runs the extracted release's own `b4work.mjs install --no-open` in a child process. */
export function defaultRunUpdateInstaller(
  params: CliUpdateInstallerParams,
): Promise<{ code: number; stdout: string; stderr: string }> {
  if (params.signal?.aborted) {
    return Promise.resolve({ code: 1, stdout: "", stderr: "Cancelled." });
  }

  return new Promise((resolveResult) => {
    const env = { ...process.env };
    delete env.B4WORK_DB_PATH;
    delete env.B4WORK_PORT;
    if (params.lockToken) {
      env[INSTALL_LOCK_TOKEN_ENV] = params.lockToken;
    } else {
      delete env[INSTALL_LOCK_TOKEN_ENV];
    }

    const timeoutMs = params.timeoutMs ?? INSTALLER_TIMEOUT_MS;
    const killGraceMs = params.killGraceMs ?? INSTALLER_KILL_GRACE_MS;

    const child = spawn(params.nodePath, [params.cliPath, "install", "--no-open"], {
      cwd: params.stagingDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let stopReason: "abort" | "timeout" | null = null;
    let stopMessage: string | null = null;
    let killGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let postKillTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      if (postKillTimer) clearTimeout(postKillTimer);
      params.signal?.removeEventListener("abort", onAbort);

      let finalStderr = stderr;
      if (stopReason === "timeout" && stopMessage) {
        const trimmed = stderr.trim();
        finalStderr = trimmed ? `${stopMessage}\n${trimmed}` : stopMessage;
      } else if (stopReason === "abort" && stopMessage && stderr.trim().length === 0) {
        finalStderr = stopMessage;
      }
      resolveResult({ code, stdout, stderr: finalStderr });
    };

    const requestStop = (reason: "abort" | "timeout", message: string) => {
      if (settled || stopReason !== null) return;
      stopReason = reason;
      stopMessage = message;
      clearTimeout(timeout);
      params.signal?.removeEventListener("abort", onAbort);

      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore if already exited
      }

      // Wait for the child installer to finish rolling back and emit "close" before resolving,
      // escalating to SIGKILL only if it hangs past the grace window.
      killGraceTimer = setTimeout(() => {
        if (settled) return;
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore if already exited
        }
        postKillTimer = setTimeout(() => {
          finish(1);
        }, POST_SIGKILL_SETTLE_MS);
        postKillTimer.unref();
      }, killGraceMs);
    };

    const onAbort = () => {
      requestStop("abort", "Cancelled.");
    };

    const timeout = setTimeout(() => {
      requestStop(
        "timeout",
        "Update timed out while installing. Your previous version should still be intact.",
      );
    }, timeoutMs);
    timeout.unref();

    params.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => {
      if (!stderr) stderr = err.message;
      finish(1);
    });
    child.on("close", (code) => {
      finish(stopReason !== null ? 1 : (code ?? 1));
    });
  });
}

/**
 * Checks GitHub Releases for a newer version of B4Work and, unless `checkOnly` is set, downloads,
 * verifies, and installs it cleanly while respecting source-checkout and installed-app boundaries.
 */
export async function runUpdateCommand(options: RunUpdateCommandOptions): Promise<number> {
  const io = createTerminalIo(options.io);
  const checkOnly = options.checkOnly === true;
  const json = options.json === true;
  const currentVersion = options.currentVersion ?? B4WORK_VERSION;
  const releaseDir = options.releaseDir !== undefined ? options.releaseDir : RELEASE_DIR;
  const home = options.home ?? homedir();
  const sudoUser = options.sudoUser !== undefined ? options.sudoUser : process.env.SUDO_USER;
  const isUsual = isUsualDbPath(options.dbPath, home);
  const fetcher = options.fetchLatestRelease ?? defaultFetchLatestRelease;
  const downloader = options.downloadReleaseTarball ?? defaultDownloadReleaseTarball;
  const runInstaller = options.runInstaller ?? defaultRunUpdateInstaller;

  const emit = (code: number, payload: Record<string, unknown>, lines: string[]): number => {
    if (json) {
      io.json(payload);
    } else {
      const write = code === 0 ? io.stdout : io.stderr;
      for (const line of lines) write(`${line}\n`);
    }
    return code;
  };

  const dataDir =
    options.dbPath && options.dbPath !== ":memory:" ? dirname(resolve(options.dbPath)) : null;

  if (!checkOnly) {
    if (!releaseDir) {
      const error =
        "This is the source code. Update it with git pull and pnpm install:app, or check for releases with: b4work update --check";
      return emit(1, { status: "blocked", reason: "source_checkout", currentVersion, error }, [
        error,
      ]);
    }
    if (!isUsual) {
      const error = `The installed app keeps its data in ${usualDbPath(home)}, so B4WORK_DB_PATH or --db can't be set here.`;
      return emit(1, { status: "blocked", reason: "non_default_data_dir", currentVersion, error }, [
        error,
      ]);
    }
    if (sudoUser) {
      const error = "B4Work is installed for one user, so run this without sudo.";
      return emit(1, { status: "blocked", reason: "sudo", currentVersion, error }, [error]);
    }
    if (dataDir && isInstallLocked(dataDir)) {
      return emit(
        1,
        {
          status: "blocked",
          reason: "in_progress",
          currentVersion,
          error: INSTALL_LOCK_BUSY_MESSAGE,
        },
        [INSTALL_LOCK_BUSY_MESSAGE],
      );
    }
  }

  const customRepo =
    options.customRepository !== undefined
      ? options.customRepository
        ? normalizeGithubRepo(options.customRepository)
        : null
      : readCustomUpdateRepository(options.dbPath);
  const defaultRepo =
    options.defaultRepository !== undefined ? options.defaultRepository : detectDefaultRepository();
  const resolved = customRepo
    ? { repository: customRepo, source: "setting" as const }
    : defaultRepo;

  if (!resolved) {
    const error = "No GitHub release repository is configured for this build.";
    return emit(1, { status: "unavailable", currentVersion, repository: null, error }, [error]);
  }

  const fetchResult = await fetcher(resolved.repository, options.signal);
  if (options.signal?.aborted) {
    return emit(1, { status: "cancelled", currentVersion, error: "Cancelled." }, ["Cancelled."]);
  }
  const checked = evaluateReleaseFetch(fetchResult, {
    currentVersion,
    repository: resolved.repository,
    checkedAt: new Date().toISOString(),
  });

  if (checked.state === "error" || checked.state === "unavailable") {
    const error = checked.message ?? "Could not check for updates.";
    return emit(
      1,
      {
        status: checked.state,
        currentVersion,
        repository: resolved.repository,
        repositorySource: resolved.source,
        error,
      },
      [error],
    );
  }

  if (checked.state === "up_to_date") {
    return emit(
      0,
      {
        status: "up_to_date",
        currentVersion,
        latestVersion: checked.latestVersion,
        tag: checked.tag,
        repository: resolved.repository,
        repositorySource: resolved.source,
        releaseUrl: checked.releaseUrl,
        publishedAt: checked.publishedAt,
      },
      [`B4Work ${currentVersion} is already up to date.`],
    );
  }

  const targetVersion = checked.latestVersion;
  const tag = checked.tag;
  if (!targetVersion || !tag) {
    const error = "Could not determine the latest release version.";
    return emit(1, { status: "error", currentVersion, error }, [error]);
  }

  const canInstall = Boolean(
    releaseDir && isUsual && !sudoUser && resolved.source === "package" && checked.installCommand,
  );

  if (checkOnly) {
    const lines = [`B4Work ${targetVersion} is available (you have ${currentVersion}).`];
    if (checked.releaseUrl) lines.push(`Release: ${checked.releaseUrl}`);
    if (canInstall) {
      lines.push("Run `b4work update` to install it.");
    } else if (!releaseDir) {
      lines.push("This is the source code. Update it with: git pull && pnpm install:app");
    } else if (checked.installCommand) {
      lines.push(`To install it, run:\n  ${checked.installCommand}`);
    } else {
      lines.push("This release does not include an installable package (b4work.tgz).");
    }
    return emit(
      0,
      {
        status: "update_available",
        currentVersion,
        latestVersion: targetVersion,
        tag,
        repository: resolved.repository,
        repositorySource: resolved.source,
        releaseUrl: checked.releaseUrl,
        publishedAt: checked.publishedAt,
        installCommand: checked.installCommand,
        canInstall,
      },
      lines,
    );
  }

  if (resolved.source !== "package") {
    const error = checked.installCommand
      ? `B4Work ${targetVersion} is available from ${resolved.repository}, but automatic updates only install from B4Work's built-in release source. To install it, run:\n  ${checked.installCommand}`
      : `B4Work ${targetVersion} is available from ${resolved.repository}, but automatic updates only install from B4Work's built-in release source.`;
    return emit(
      1,
      {
        status: "blocked",
        reason: "custom_repository",
        currentVersion,
        latestVersion: targetVersion,
        tag,
        repository: resolved.repository,
        repositorySource: resolved.source,
        releaseUrl: checked.releaseUrl,
        installCommand: checked.installCommand,
        error,
      },
      [error],
    );
  }

  if (!checked.installCommand) {
    const error = `B4Work ${targetVersion} is available${checked.releaseUrl ? ` at ${checked.releaseUrl}` : ""}, but it does not include an installable package (b4work.tgz).`;
    return emit(
      1,
      {
        status: "unavailable",
        currentVersion,
        latestVersion: targetVersion,
        tag,
        repository: resolved.repository,
        repositorySource: resolved.source,
        releaseUrl: checked.releaseUrl,
        error,
      },
      [error],
    );
  }

  const lock = dataDir ? acquireInstallLock(dataDir, { source: "cli-update" }) : null;
  if (dataDir && !lock) {
    return emit(
      1,
      {
        status: "blocked",
        reason: "in_progress",
        currentVersion,
        targetVersion,
        error: INSTALL_LOCK_BUSY_MESSAGE,
      },
      [INSTALL_LOCK_BUSY_MESSAGE],
    );
  }

  try {
    if (!json) io.stdout(`Downloading B4Work ${targetVersion}...\n`);
    let tarball: Buffer;
    try {
      tarball = await downloader({
        repository: resolved.repository,
        tag,
        onProgress: () => {},
        signal: options.signal,
      });
    } catch (err) {
      if (options.signal?.aborted) {
        return emit(1, { status: "cancelled", currentVersion, error: "Cancelled." }, [
          "Cancelled.",
        ]);
      }
      const error =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : "Could not download the release from GitHub.";
      return emit(
        1,
        { status: "failed", phase: "downloading", currentVersion, targetVersion, error },
        [error],
      );
    }

    const stagingDir = mkdtempSync(join(tmpdir(), "b4work-cli-update-"));
    try {
      if (process.platform !== "win32") {
        try {
          chmodSync(stagingDir, 0o700);
        } catch {
          // Ignore platform chmod limitations
        }
      }

      let extracted: ReturnType<typeof extractReleaseTarball>;
      try {
        extracted = extractReleaseTarball(tarball, stagingDir, targetVersion);
      } catch (err) {
        const error =
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : "Downloaded release package failed verification.";
        return emit(
          1,
          { status: "failed", phase: "extracting", currentVersion, targetVersion, error },
          [error],
        );
      }

      if (!json) io.stdout(`Installing B4Work ${targetVersion}...\n`);
      const result = await runInstaller({
        nodePath: lastingNodePath(process.execPath),
        cliPath: join(extracted.releaseDir, "b4work.mjs"),
        stagingDir,
        targetVersion,
        signal: options.signal,
        lockToken: lock?.token,
      });

      if (result.code !== 0) {
        const raw = (result.stderr || result.stdout).trim().replace(/^Error:\s*/i, "");
        const error =
          raw ||
          `Update failed (exit code ${result.code}). Your previous version is still running.`;
        return emit(
          1,
          { status: "failed", phase: "installing", currentVersion, targetVersion, error },
          [error],
        );
      }

      const runningLine = result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.includes("is running at "));
      const url = runningLine ? (runningLine.split("is running at ")[1]?.trim() ?? null) : null;
      const lines = [`Updated B4Work from ${currentVersion} to ${targetVersion}.`];
      if (runningLine) lines.push(runningLine);

      return emit(
        0,
        {
          status: "updated",
          fromVersion: currentVersion,
          toVersion: targetVersion,
          tag,
          repository: resolved.repository,
          releaseUrl: checked.releaseUrl,
          ...(url ? { url } : {}),
        },
        lines,
      );
    } finally {
      try {
        rmSync(stagingDir, { recursive: true, force: true, maxRetries: 5 });
      } catch {
        // Ignore best-effort temp cleanup
      }
    }
  } finally {
    lock?.release();
  }
}
