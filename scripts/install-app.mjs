#!/usr/bin/env node
// Installs the B4Work in this folder on this computer. On a Mac it also builds the app, puts it in
// the Applications folder and opens it.
//
// `pnpm install:app` builds the release first.
import { spawnSync } from "node:child_process";
import { accessSync, constants, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const release = join(root, "dist/b4work/b4work.mjs");

/** Runs a program that says itself what is wrong when it doesn't work. */
function run(program, ...args) {
  const { status } = spawnSync(program, args, { stdio: "inherit" });
  if (status !== 0) process.exit(status ?? 1);
}

if (process.platform === "darwin") {
  run(process.execPath, join(root, "scripts/build-desktop.mjs"));
  const wasOpen = quitApp(); // Before anything changes, because it may have to stay open
  run(process.execPath, release, "install", "--no-open");
  installMacApp(join(root, "dist/desktop/B4Work.app"), { wasOpen });
} else {
  run(process.execPath, release, "install");
}

function installMacApp(built, { wasOpen }) {
  const own = join(homedir(), "Applications"); // For people who may not change the usual one
  const folder =
    ["/Applications", own].find((place) => existsSync(join(place, "B4Work.app"))) ??
    (canWrite("/Applications") ? "/Applications" : own);
  const app = join(folder, "B4Work.app");

  mkdirSync(folder, { recursive: true });
  rmSync(app, { recursive: true, force: true });
  cpSync(built, app, { recursive: true, verbatimSymlinks: true });
  rmSync(built, { recursive: true }); // Or Spotlight would find two of them
  console.log(`The app is in ${folder}`);
  run("open", ...(wasOpen ? ["--background"] : []), app);
}

function canWrite(folder) {
  try {
    accessSync(folder, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Quits the app the way ⌘Q does, and returns whether it was open. B4Work itself goes on in the
 * background. AppleScript could do the same, but macOS would ask for permission.
 */
function quitApp() {
  const script = `
    ObjC.import("AppKit");
    ObjC.import("signal");
    let apps = [];
    // About one time in a hundred, macOS doesn't find an app that is open
    for (let i = 0; i < 5 && apps.length === 0; i += 1) {
      if (i > 0) delay(0.1);
      apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier("com.b4work.app").js;
    }
    const processes = apps.map((app) => app.processIdentifier);
    const isOpen = () => processes.some((id) => $.kill(id, 0) === 0);
    for (const app of apps) app.terminate;
    for (let i = 0; i < 300 && isOpen(); i += 1) delay(0.1);
    isOpen() ? "still open" : apps.length > 0 ? "was open" : "";`;
  const { stdout } = spawnSync("osascript", ["-l", "JavaScript", "-e", script], {
    encoding: "utf8",
  });
  if (stdout.trim() === "still open") {
    console.error("The app is still open. Quit it, and then run this again.");
    process.exit(1);
  }
  return stdout.trim() === "was open";
}
