import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

// A release keeps everything in one folder (see scripts/build-package.mjs), while each part has a
// folder of its own in the repository.
const here = import.meta.dirname;
const isRelease = !import.meta.filename.endsWith(".ts");

/** True when running directly from the repository's TypeScript source instead of a built release. */
export const IS_SOURCE_CHECKOUT = !isRelease;

/** Everything of the release that this runs from, or null in the repository. */
export const RELEASE_DIR = isRelease ? join(here, "..") : null;

/** Runs the `b4work` command, which starts everything else. */
export const CLI_PATH = isRelease ? join(here, "../b4work.mjs") : join(here, "cli.ts");

/** The installed app's data folder (`~/.b4work`), resolved from `home`. */
export function usualDataDir(home = homedir()): string {
  return resolve(join(home, ".b4work"));
}

/** Where the installed app keeps its database (`~/.b4work/state.sqlite`), resolved from `home`. */
export function usualDbPath(home = homedir()): string {
  return join(usualDataDir(home), "state.sqlite");
}

/** Where the data is, unless the user says otherwise. The installed app always uses this. */
export const USUAL_DB_PATH = usualDbPath();

/** Resolves symlinks on the closest existing ancestor so comparisons agree across `/var` and `/private/var`. */
function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return abs;
    tail.push(basename(cursor));
    cursor = parent;
  }
  try {
    const real = realpathSync(cursor);
    return tail.length > 0 ? join(real, ...tail.reverse()) : real;
  } catch {
    return abs;
  }
}

/** Whether two paths refer to the same location (case-insensitive on Windows). */
export function isSamePath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const left = canonicalizePath(a);
  const right = canonicalizePath(b);
  return platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** Whether `dbPath` is the installed app's database (`~/.b4work/state.sqlite`). */
export function isUsualDbPath(
  dbPath: string,
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (dbPath === ":memory:") return false;
  return isSamePath(dbPath, usualDbPath(home), platform);
}

/** Whether `targetPath` is `~/.b4work` itself or anything inside it. */
export function isInsideUsualDataDir(
  targetPath: string,
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (targetPath === ":memory:") return false;
  const dir = canonicalizePath(usualDataDir(home));
  const target = canonicalizePath(targetPath);
  const normDir = platform === "win32" ? dir.toLowerCase() : dir;
  const normTarget = platform === "win32" ? target.toLowerCase() : target;
  return normTarget === normDir || normTarget.startsWith(`${normDir}${sep}`);
}

/** Where everything of B4Work is, once it is installed. */
export function layoutOf(dbPath: string) {
  const dataDir = dirname(dbPath);
  const appDir = join(dataDir, "app");
  return {
    dbPath,
    dataDir,
    appDir,
    command: join(appDir, "b4work.mjs"),
    log: join(dataDir, "daemon.log"),
  };
}
export type Layout = ReturnType<typeof layoutOf>;

/** The web app, once it is built. */
export const WEB_DIR = isRelease ? join(here, "../web") : join(here, "../../web/dist");

/** Release notes shipped with the app, or CHANGELOG.md in the repository. */
export const CHANGELOG_PATH = isRelease
  ? join(here, "../CHANGELOG.md")
  : join(here, "../../../CHANGELOG.md");

/** Manifest of the packaged release, or null in the repository. */
export const RELEASE_MANIFEST_PATH = isRelease ? join(here, "../package.json") : null;

/**
 * The Node program to start B4Work with later on. Homebrew keeps every version in a folder of its
 * own and deletes the old one on an update, so this takes the link that leads to the newest one.
 * The Mac app is Node too, but only when it's started by the script in it.
 */
export function lastingNodePath(execPath = process.execPath): string {
  const homebrew = /^(.+)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/.exec(execPath);
  const macApp = /^(.+\.app\/Contents)\/MacOS\/[^/]+$/.exec(execPath);
  const path = homebrew
    ? `${homebrew[1]}/opt/${homebrew[2]}/bin/node`
    : macApp
      ? `${macApp[1]}/Resources/node`
      : execPath;
  return existsSync(path) ? path : execPath;
}
