// Installs the app for real, with B4Work and everything else that belongs to it. That takes the
// place of whatever B4Work is on the computer, so it only runs on GitHub's computers, which are
// thrown away.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { _electron } from "playwright";
import { environment, version } from "../package/support/release.mjs";
import { isOnGitHub, macApp, until } from "./support/desktop.mjs";

const options = { skip: !isOnGitHub && "It would replace the B4Work on this computer" };
const app = "/Applications/B4Work.app";
const program = join(app, "Contents/MacOS/B4Work");
/** The Node that comes with the app. */
const node = join(app, "Contents/Resources/node");
const dataDir = join(homedir(), ".b4work");
const command = join(dataDir, "app/b4work.mjs");
const manifest = join(dataDir, "app/package.json");
const url = "http://127.0.0.1:4310";

const b4work = (...args) =>
  spawnSync(node, [command, ...args], { encoding: "utf8", env: environment() });
const processId = () => JSON.parse(readFileSync(join(dataDir, "state.sqlite.pid"), "utf8")).pid;
const isRunning = () =>
  fetch(url).then(
    () => true,
    () => false,
  );
const readVersion = () => JSON.parse(readFileSync(manifest, "utf8")).version;

/** Opens the app as someone does who has nothing else, not even Node. */
async function open(t) {
  const env = { ...environment(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  const desktop = await _electron.launch({ executablePath: program, env });
  const quit = () => desktop.close();
  t.after(quit);
  const main = await until("B4Work is there", () =>
    desktop
      .windows()
      .find(
        (page) =>
          page.url().startsWith(`${url}/`) &&
          !page.url().startsWith(`${url}/add`) &&
          !page.url().startsWith(`${url}/focus`),
      ),
  );
  return { main, quit };
}

before(() => {
  if (!options.skip) cpSync(macApp, app, { recursive: true, verbatimSymlinks: true });
});
after(() => {
  if (options.skip) return;
  b4work("uninstall");
  rmSync(app, { recursive: true, force: true });
});

test(
  "opening the app installs B4Work, which goes on after the app is closed",
  options,
  async (t) => {
    assert.equal(existsSync(dataDir), false, "This computer has a B4Work already");
    const { main, quit } = await open(t);
    await main.getByRole("dialog", { name: "Welcome to B4Work" }).waitFor();
    assert.equal(readVersion(), version);
    const job = readFileSync(
      join(homedir(), "Library/LaunchAgents/com.b4work.daemon.plist"),
      "utf8",
    );
    assert.ok(job.includes(`<string>${node}</string>`), job);

    await quit();
    assert.equal(await isRunning(), true);
    assert.equal(b4work("add", "Water the plants").status, 0);
  },
);

test("a newer app brings its B4Work along, and the data stays", options, async (t) => {
  const older = { ...JSON.parse(readFileSync(manifest, "utf8")), version: "0.9.0" };
  writeFileSync(manifest, JSON.stringify(older));
  const before = processId();
  await open(t);
  assert.equal(readVersion(), version);
  assert.notEqual(processId(), before);
  assert.match(b4work("search", "plants").stdout, /Water the plants/);
});

test("the app starts a B4Work that someone has stopped", options, async (t) => {
  assert.match(b4work("stop").stdout, /has stopped/);
  assert.equal(await isRunning(), false);
  await open(t);
  assert.equal(await isRunning(), true);
});

test("one command puts a new version in place while the app is open", options, async () => {
  const findApp = () =>
    spawnSync("pgrep", ["-f", `^${program}`], { encoding: "utf8" }).stdout.trim();
  execFileSync("open", [app]);
  const before = await until("the app is open", findApp);
  const script = join(import.meta.dirname, "../../scripts/install-app.mjs");
  execFileSync(process.execPath, [script], { stdio: "inherit" });
  const now = await until("the app is open again", findApp);
  assert.notEqual(now, before);
  assert.equal(existsSync(macApp), false); // There is only the one in the Applications folder
  assert.equal(await isRunning(), true);
  spawnSync("kill", now.split("\n"));
});
