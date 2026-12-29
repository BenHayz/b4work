import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { findOwnDaemon } from "../../server/src/daemonDiscovery.ts";
import { layoutOf, USUAL_DB_PATH } from "../../server/src/paths.ts";
import { terminalPath } from "./terminalPath.ts";
import { isOlder } from "./versions.ts";

// The app brings a release of B4Work, and Node to run it with. It puts B4Work on the computer the
// way `b4work install` does in a terminal, so that it makes no difference which one someone uses.

/** Validates an explicit `B4WORK_URL` override, refusing non-HTTP(S) schemes and embedded credentials. */
export function parseOverrideUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`B4WORK_URL is not a valid address: "${trimmed}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`B4WORK_URL must use http:// or https:// (got ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("B4WORK_URL must not contain a username or password.");
  }
  return trimmed;
}

/**
 * Makes sure that B4Work runs, and returns its address. If it isn't on this computer yet, or is
 * older than the app, that changes first.
 */
export async function startDaemon(options: {
  dbPath: string;
  /** Of the app, and of the B4Work in it. */
  version: string;
  /** The user has just logged in, so the system is starting B4Work too. */
  isLogin: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<{ url: string /** Why the older version still runs. */; problem?: string }> {
  const { dbPath, version, isLogin, env = process.env } = options;
  if (env.B4WORK_URL?.trim()) return { url: parseOverrideUrl(env.B4WORK_URL) };

  let daemon = await findOwnDaemon(dbPath);
  for (let i = 0; isLogin && !daemon && i < 60; i += 1) {
    await sleep(500);
    daemon = await findOwnDaemon(dbPath);
  }

  let problem: string | undefined;
  // Another database is for trying something out, which leaves the installed version alone
  if (dbPath === USUAL_DB_PATH) {
    const installed = installedVersion();
    try {
      if (!installed || isOlder(installed, version)) {
        await b4work(dbPath, "install", "--no-open");
        daemon = await findOwnDaemon(dbPath);
      }
    } catch (err) {
      if (!installed) throw err;
      problem = (err as Error).message;
    }
  }
  if (!daemon) {
    await b4work(dbPath, "start");
    daemon = await findOwnDaemon(dbPath);
  }
  if (!daemon) throw new Error("It has started, but gives no answer.");
  return { url: daemon.url, problem };
}

function installedVersion(): string | null {
  try {
    const manifest = join(layoutOf(USUAL_DB_PATH).appDir, "package.json");
    return JSON.parse(readFileSync(manifest, "utf8")).version;
  } catch {
    return null;
  }
}

/** Runs a command of the release in the app. When it doesn't work, the error is what it says. */
async function b4work(dbPath: string, ...args: string[]): Promise<void> {
  const env = {
    ...process.env,
    B4WORK_DB_PATH: dbPath,
    // Where B4Work is going to look for git, agents and other programs
    PATH: await terminalPath(),
  };
  const inApp = (name: string) => join(process.resourcesPath, name);
  await new Promise<void>((resolve, reject) => {
    execFile(inApp("node"), [inApp("b4work/b4work.mjs"), ...args], { env }, (err, _, stderr) => {
      const problem = stderr.trim().replace(/^Error: /, "");
      if (err) reject(new Error(problem || err.message));
      else resolve();
    });
  });
}
