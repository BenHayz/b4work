import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { _electron } from "playwright";
import { environmentWithHome } from "../../e2e/support/app.mjs";

/** What `pnpm package:desktop` made. */
export const macApp = join(import.meta.dirname, "../../../dist/desktop/B4Work.app");

/** Nobody uses GitHub's computers, so a test can change them. */
export const isOnGitHub = process.env.GITHUB_ACTIONS === "true";

/**
 * A copy of the app that someone doesn't notice while they work: it has no icon in the Dock, never
 * comes to the front, asks nothing, and to macOS it isn't the B4Work that they have.
 */
function makeQuietCopy() {
  const folder = mkdtempSync(join(tmpdir(), "b4work-desktop-"));
  process.on("exit", () => rmSync(folder, { recursive: true, force: true }));
  const app = join(folder, "B4Work.app");
  execFileSync("cp", ["-Rc", macApp, app]); // Without -c, it would take a while and a lot of space

  const code = join(app, "Contents/Resources/app");
  const manifest = JSON.parse(readFileSync(join(code, "package.json"), "utf8"));
  cpSync(join(import.meta.dirname, "quiet.mjs"), join(code, "quiet.mjs"));
  writeFileSync(join(code, "package.json"), JSON.stringify({ ...manifest, main: "quiet.mjs" }));

  const plist = join(app, "Contents/Info.plist");
  execFileSync("plutil", ["-replace", "CFBundleIdentifier", "-string", "com.b4work.test", plist]);
  execFileSync("plutil", ["-replace", "LSUIElement", "-bool", "true", plist]);
  // Leave the installed app's `b4work://` URL scheme registration untouched during tests
  try {
    execFileSync("plutil", ["-remove", "CFBundleURLTypes", plist], { stdio: "pipe" });
  } catch {
    // Older app builds without CFBundleURLTypes
  }
  execFileSync("codesign", ["--force", "--sign", "-", app], { stdio: "pipe" });
  return app;
}
const executablePath = join(makeQuietCopy(), "Contents/MacOS/B4Work");
const args = ["--hidden", "-NSStatusItem Visible Item-0", "NO"]; // Nothing in the menu bar

/** Asks until there is an answer. */
export async function until(what, ask) {
  for (let i = 0; i < 300; i += 1) {
    const answer = await ask();
    if (answer) return answer;
    await sleep(50);
  }
  throw new Error(`Waited too long until ${what}`);
}

/** The app keeps its own settings next to the database. */
function prepare({ dbPath, home, baseUrl, port }) {
  const userData = join(dirname(dbPath), "desktop");
  mkdirSync(userData, { recursive: true });
  // The usual keys may belong to the B4Work that the person at this computer works with
  const settings = { addKeys: "Control+Option+Shift+Command+F19" };
  writeFileSync(join(userData, "settings.json"), JSON.stringify(settings));

  const others = Object.entries(environmentWithHome(home));
  return {
    ...Object.fromEntries(
      others.filter(([name]) => !name.startsWith("B4WORK_") && name !== "ELECTRON_RUN_AS_NODE"),
    ),
    B4WORK_DB_PATH: dbPath,
    B4WORK_NO_DIALOGS: "1",
    ...(baseUrl ? { B4WORK_URL: baseUrl } : { B4WORK_PORT: String(port) }),
  };
}

/**
 * Starts the app and returns at once, for a test about how it starts. What it asks is in its output.
 */
export function openDesktop(folder) {
  const app = spawn(executablePath, args, {
    env: prepare(folder),
    stdio: ["ignore", "pipe", "ignore"],
  });
  folder.cleanups.push(() => app.kill("SIGKILL"));
  return app;
}

/**
 * Starts the app, and returns once its pages are there. With `baseUrl` it shows a B4Work that runs
 * already, and otherwise it starts one for that database, on `port`.
 */
export async function startDesktop(folder) {
  const env = prepare(folder);
  const app = await _electron.launch({ executablePath, args, env });
  const answerWith = (button) =>
    app.evaluate((_electron, button) => {
      global.answer = button;
    }, button);

  const program = app.process();
  const exited = once(program, "exit");
  let output = "";
  program.stdout.on("data", (text) => {
    output += text;
  });
  folder.cleanups.push(async () => {
    const killing = setTimeout(() => program.kill("SIGKILL"), 10_000);
    await answerWith(1).catch(() => {}); // The test may have closed it already
    await app.close().catch(() => {});
    await exited;
    clearTimeout(killing);
  });
  folder.cleanups.unshift(async () => {
    assert.deepEqual(await exited, [0, null], "The app didn't quit when it was asked to");
    assert.doesNotMatch(output, /JavaScript error/); // From Electron, about a mistake in the app
  });

  return {
    app,
    /**
     * The page in the window with this address, once it's there. After windows were closed, `old` has
     * to name them: Playwright may still list them for a moment.
     */
    pageAt: (path, old = []) =>
      until(`${path} is open`, () =>
        app.windows().find((page) => !old.includes(page) && page.url().endsWith(path)),
      ),
    isShown: async (page) => (await app.browserWindow(page)).evaluate((win) => win.isVisible()),
    /** Picks something from the menu at the top of the screen. */
    choose: (menu, label) =>
      app.evaluate(
        ({ Menu }, [menu, label]) => {
          const inBar = Menu.getApplicationMenu().items.find((item) => item.label === menu);
          inBar.submenu.items.find((item) => item.label === label).click();
        },
        [menu, label],
      ),
    /** What the app has asked, or told about. */
    asked: () => app.evaluate(() => global.asked),
    /** What the user says from now on, as the number of the button. The last one, 1, is to quit. */
    answerWith,
    /** Folder path returned by the next native folder dialog, or null to simulate Cancel. */
    pickFolderWith: (dir) =>
      app.evaluate((_electron, dir) => {
        global.pickedFolder = dir;
      }, dir),
    /** What was opened in the browser or in the email app. */
    opened: () => app.evaluate(() => global.opened),
    /** Opens the app a second time, while it runs. */
    openAgain: () => spawnSync(executablePath, args, { env, timeout: 20_000 }),
  };
}
