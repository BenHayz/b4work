import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { formatDisplayVersion, parseBuildInfo, stripTerminalControlChars } from "@b4work/contracts";
import {
  classifyStorageError,
  isDatabaseFileHeaderInvalid,
  isValidRegularBackup,
  listBackups,
  readBackupStatus,
} from "@b4work/core";
import { type Background, backgroundOf, startedByHand, thisComputer } from "./background.ts";
import { currentDisplayVersion } from "./buildInfo.ts";
import { type DaemonProbe, findOwnDaemon, probeDaemon } from "./daemonDiscovery.ts";
import {
  checkPort,
  formatUninstallMessage,
  install,
  readPort,
  startApp,
  stopApp,
  uninstall,
} from "./install.ts";
import {
  CLI_PATH,
  isUsualDbPath,
  lastingNodePath,
  layoutOf,
  RELEASE_DIR,
  usualDbPath,
} from "./paths.ts";
import { openAddress } from "./programs.ts";
import { readPrivateFile } from "./security.ts";

const NOT_RUNNING = "B4Work is not running. Start it with: b4work start";
const CORRUPT_CLI_ADVICE =
  "Run `b4work doctor` to check it, or go back to a backup with `b4work backup restore <file>`.";

/** The commands that put B4Work on the computer, start it and stop it. */
export function appCommands(dbPath: string, say: (text: string) => void = console.log) {
  const print = (text: string) => say(stripTerminalControlChars(text));
  const layout = layoutOf(dbPath);
  // npx and pnpm add folders to the PATH that are only for this one command
  const path = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((dir) => !/node_modules|node-gyp-bin/.test(dir))
    .join(delimiter);
  const job = { node: lastingNodePath(), command: layout.command, path, log: layout.log };
  /** Null with another database, so that trying something out never touches the installed app. */
  const installed: Background | null = isUsualDbPath(dbPath)
    ? backgroundOf(thisComputer, job)
    : null;

  async function start({ wait = true } = {}): Promise<void> {
    const running = await findOwnDaemon(dbPath);
    if (running) return print(`B4Work is already running at ${running.url}`);

    let background: Background;
    let port = readPort(layout.dataDir);
    if (installed?.isRegistered()) {
      background = installed;
      await background.stop(); // After a crash, the system may be waiting to try again
      if (existsSync(layout.command)) background.register(); // Node may have moved since
    } else {
      const manualEnv: Record<string, string> = { B4WORK_DB_PATH: dbPath };
      if (process.env.B4WORK_PORT?.trim()) manualEnv.B4WORK_PORT = process.env.B4WORK_PORT.trim();
      if (process.env.B4WORK_HOST?.trim()) manualEnv.B4WORK_HOST = process.env.B4WORK_HOST.trim();
      if (process.env.B4WORK_TOKEN?.trim())
        manualEnv.B4WORK_TOKEN = process.env.B4WORK_TOKEN.trim();
      background = startedByHand(thisComputer, { ...job, command: CLI_PATH, env: manualEnv });
      port = Number(process.env.B4WORK_PORT) || port;
    }
    await checkPort(port);
    if (!wait) return background.start();
    print(`B4Work is running at ${await startApp(background, layout)}`);
  }

  async function stop(): Promise<void> {
    if (!(await stopApp(installed, dbPath))) return print("B4Work is not running.");
    const isBack = installed?.isRegistered() && installed.startsAtLogin;
    print(`B4Work has stopped.${isBack ? " It starts again when you log in." : ""}`);
  }

  function readDaemonToken(): string | undefined {
    return (
      process.env.B4WORK_TOKEN?.trim() ||
      readPrivateFile(join(layout.dataDir, "daemon.token"))?.trim()
    );
  }

  async function openInBrowser(url: string): Promise<void> {
    const openUrl = await resolveOpenUrl(url, readDaemonToken());
    // Without a browser there's nothing to do: the address is already on the screen
    void openAddress(openUrl);
  }

  return {
    start,
    stop,

    async restart(): Promise<void> {
      await stopApp(installed, dbPath);
      await start();
    },

    async open(): Promise<void> {
      const daemon = await findOwnDaemon(dbPath);
      if (!daemon) throw new Error(NOT_RUNNING);
      await openInBrowser(daemon.url);
    },

    async install({ port, open = true }: { port?: number; open?: boolean } = {}): Promise<void> {
      if (!RELEASE_DIR) {
        throw new Error("This is the source code. Install a release of it with: pnpm install:app");
      }
      if (!installed) {
        throw new Error(
          `The installed app keeps its data in ${usualDbPath()}, so B4WORK_DB_PATH can't be set here.`,
        );
      }
      if (process.env.SUDO_USER) {
        throw new Error("B4Work is installed for one user, so run this without sudo.");
      }
      const cancel = new AbortController();
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
        process.on(signal, () => cancel.abort(new Error("Cancelled.")));
      }

      const { url, isNew } = await install({
        layout,
        background: installed,
        releaseDir: RELEASE_DIR,
        port,
        signal: cancel.signal,
      });
      print(`B4Work ${currentDisplayVersion()} is running at ${url}`);
      if (!isNew) return;
      print(
        installed.startsAtLogin
          ? "It starts whenever you log in."
          : `This computer has no systemd to start it. After you log in, run: node ${layout.command} start`,
      );
      print(`\nTo use the b4work command in a terminal, run: npm install -g ${layout.appDir}`);
      if (open) await openInBrowser(url);
    },

    async uninstall(): Promise<void> {
      if (!installed || !(existsSync(layout.appDir) || installed.isRegistered())) {
        return print("B4Work is not installed.");
      }
      const result = await uninstall(layout, installed);
      print(formatUninstallMessage(result));
    },

    /** Returns whether it's running. `url` is where to look, unless it's the usual place. */
    async status({ json = false, url }: { json?: boolean; url?: string } = {}): Promise<boolean> {
      const own = await findOwnDaemon(dbPath);
      const baseUrl =
        url ??
        own?.url ??
        (isUsualDbPath(dbPath) ? `http://127.0.0.1:${readPort(layout.dataDir)}` : null);
      let token: string | undefined;
      let tokenError: string | null = null;
      try {
        token = readDaemonToken();
      } catch (err) {
        const storage = classifyStorageError(err, {
          dbPath,
          targetPath: join(layout.dataDir, "daemon.token"),
          operation: "open",
        });
        tokenError = storage ? storage.message : err instanceof Error ? err.message : String(err);
      }
      const probe: DaemonProbe = tokenError
        ? { status: "error", code: "STORAGE_ERROR", serverError: tokenError, problem: tokenError }
        : baseUrl
          ? await probeDaemon(baseUrl, token ?? "", { checkDb: true })
          : { status: "unreachable", problem: `No B4Work daemon is running for ${dbPath}` };
      const backups = listBackups(dbPath).filter(isValidRegularBackup);
      const offlineCorrupt =
        probe.status === "unreachable" &&
        existsSync(dbPath) &&
        (Boolean(readBackupStatus(dbPath)?.corrupt) || isDatabaseFileHeaderInvalid(dbPath));
      const isCorrupt =
        (probe.status === "error" && probe.code === "DATABASE_CORRUPT") || offlineCorrupt;

      const probeBuild = probe.status === "ok" ? parseBuildInfo(probe.health.build) : null;
      if (json) {
        const answer =
          probe.status === "ok"
            ? {
                online: true,
                baseUrl,
                version: probe.health.version,
                ...(probeBuild ? { build: probeBuild } : {}),
                dbPath,
                enabledModules: probe.health.enabledModules,
                backupsCount: backups.length,
              }
            : isCorrupt
              ? {
                  online: false,
                  running: !offlineCorrupt,
                  corrupt: true,
                  code: "DATABASE_CORRUPT",
                  baseUrl,
                  dbPath,
                  error: offlineCorrupt
                    ? `Your B4Work database is damaged. ${CORRUPT_CLI_ADVICE}`
                    : `${probe.problem}. ${CORRUPT_CLI_ADVICE}`,
                  backupsCount: backups.length,
                }
              : {
                  online: false,
                  ...(probe.code ? { code: probe.code } : {}),
                  baseUrl,
                  dbPath,
                  error: probe.serverError ?? probe.problem,
                };
        say(JSON.stringify(answer, null, 2));
        return probe.status === "ok";
      }

      if (probe.status === "ok") {
        const displayVersion = formatDisplayVersion(String(probe.health.version), probeBuild);
        print(`B4Work ${displayVersion} is running at ${baseUrl}`);
        if (installed?.isRegistered() && installed.startsAtLogin) {
          print("It starts whenever you log in.");
        }
      } else if (isCorrupt) {
        print(
          offlineCorrupt
            ? "B4Work is not running. Your B4Work database is damaged."
            : `${probe.problem}.`,
        );
        print(CORRUPT_CLI_ADVICE);
      } else if (probe.status === "unreachable") {
        print(NOT_RUNNING);
      } else {
        print(probe.serverError ?? `${probe.problem}.`);
      }
      const newest = backups[0] && new Date(backups[0].createdAt).toLocaleString();
      print(`\nData:    ${existsSync(dbPath) ? dbPath : "none yet"}`);
      print(`Backups: ${newest ? `${backups.length}, the last one from ${newest}` : "none yet"}`);
      return probe.status === "ok";
    },
  };
}

/**
 * Exchanges the local human `daemon.token` for a short-lived, single-use handoff code so
 * `b4work open` signs the browser in without ever placing `daemon.token` in any URL or log.
 * Falls back to `baseUrl` when no token is available or the daemon cannot issue a handoff code.
 */
export async function resolveOpenUrl(
  baseUrl: string,
  token: string | null | undefined,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const trimmedToken = token?.trim();
  if (!trimmedToken) return baseUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_500);
  try {
    const origin = baseUrl.replace(/\/+$/, "");
    const res = await fetchFn(`${origin}/api/auth/handoff`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${trimmedToken}`,
        "content-type": "application/json",
      },
      body: "{}",
      signal: controller.signal,
    });
    if (!res.ok) return baseUrl;
    const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
    if (typeof body?.code !== "string" || !body.code) return baseUrl;
    const target = new URL(baseUrl);
    target.searchParams.set("handoff", body.code);
    return target.toString();
  } catch {
    return baseUrl;
  } finally {
    clearTimeout(timer);
  }
}
