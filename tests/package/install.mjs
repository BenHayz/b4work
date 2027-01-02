// Installs B4Work for real, with everything that can go wrong. That takes the place of whatever
// B4Work is on the computer, so it only runs on GitHub's computers, which are thrown away.
import assert from "node:assert/strict";
import { execSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  displayVersion,
  environment,
  freePort,
  installWithNpm,
  version,
} from "./support/release.mjs";

const options = {
  skip: process.env.GITHUB_ACTIONS !== "true" && "It would replace the B4Work on this computer",
};
const dataDir = join(homedir(), ".b4work");
const succeeds = (program, ...args) => spawnSync(program, args).status === 0;

const isMac = process.platform === "darwin";
const isWindows = process.platform === "win32";
const hasSystemd = succeeds("systemctl", "--user", "show-environment");
const hasJobFile = isMac || hasSystemd; // Both also start B4Work again after a crash
const jobFile = join(
  homedir(),
  isMac ? "Library/LaunchAgents/com.b4work.daemon.plist" : ".config/systemd/user/b4work.service",
);

/** Any Node can run B4Work, for example the one in the Mac app. */
const node = process.env.B4WORK_TEST_NODE ?? process.execPath;

let downloaded;
let port;
let url;

before(async () => {
  if (options.skip) return;
  downloaded = installWithNpm();
  port = await freePort();
  url = `http://127.0.0.1:${port}`;
});
after(() => downloaded?.remove());

/** Runs a command of the version that was downloaded, or of another one. */
function b4work(...args) {
  const command = args[0].endsWith(".mjs") ? args.shift() : downloaded.command;
  const { status, stdout, stderr } = spawnSync(node, [command, ...args], {
    encoding: "utf8",
    env: environment(),
  });
  return { status, output: stdout + stderr };
}

function startsAtLogin() {
  if (isMac) return existsSync(jobFile);
  if (isWindows) return loginCommand() !== undefined;
  return succeeds("systemctl", "--user", "is-enabled", "b4work.service");
}
function loginCommand() {
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  const { stdout } = spawnSync("reg", ["query", key, "/v", "B4Work"], { encoding: "utf8" });
  return /REG_SZ\s+(.+)/.exec(stdout)?.[1].trim();
}

const isRunning = () => JSON.parse(b4work("status", "--json").output).online;
async function waitUntilRunning() {
  for (let i = 0; i < 60 && !isRunning(); i += 1) await new Promise((r) => setTimeout(r, 500));
  assert.ok(isRunning(), readFileSync(join(dataDir, "daemon.log"), "utf8"));
}
const processId = () => JSON.parse(readFileSync(join(dataDir, "state.sqlite.pid"), "utf8")).pid;

test("one command installs B4Work and starts it", options, async () => {
  const { status, output } = b4work("install", "--no-open", "--port", String(port));
  assert.equal(status, 0, output);
  assert.ok(output.includes(`B4Work ${displayVersion} is running at ${url}`), output);
  assert.match(await (await fetch(url)).text(), /<title>B4Work<\/title>/);
  assert.equal(startsAtLogin(), hasJobFile || isWindows);
  assert.equal(b4work("add", "Water the plants").status, 0);
});

test("it comes back after a crash", { skip: options.skip || !hasJobFile }, async () => {
  const before = processId();
  process.kill(before, "SIGKILL");
  await waitUntilRunning();
  assert.notEqual(processId(), before);
});

test("it stops, and starts on the same port", options, async () => {
  assert.match(b4work("stop").output, /^B4Work has stopped\./);
  assert.equal(isRunning(), false);
  if (isWindows) {
    // As Windows does it when the user logs in
    execSync(loginCommand(), { env: environment() });
    await waitUntilRunning();
    assert.match(b4work("restart").output, /is running at/);
  }
  assert.ok(b4work("start").output.includes(url));
  assert.ok(isRunning());
});

test("it starts again after Node moved", { skip: options.skip || !hasJobFile }, () => {
  b4work("stop");
  writeFileSync(jobFile, readFileSync(jobFile, "utf8").replace(node, "/old/node"));
  assert.ok(b4work("start").output.includes(url));
  assert.ok(isRunning());
});

test("a broken update leaves the version that works", options, () => {
  const broken = join(downloaded.folder, "broken");
  cpSync(join(downloaded.command, ".."), broken, { recursive: true });
  const command = join(broken, "b4work.mjs");
  const start = 'if (process.argv[2] === "serve") throw new Error("This version is broken");\n';
  writeFileSync(command, readFileSync(command, "utf8") + start);

  const { status, output } = b4work(command, "install", "--no-open");
  assert.equal(status, 1, output);
  assert.match(output, /This version is broken/);
  assert.match(output, /The version you had is running again/);
  assert.ok(isRunning());
});

test("an update keeps the port and the data", options, async () => {
  const { status, output } = b4work("install", "--no-open");
  assert.equal(status, 0, output);
  assert.ok((await fetch(url)).ok);
  assert.match(b4work("search", "plants").output, /Water the plants/);
});

test("an agent gets connected to the installed app", options, () => {
  const settings = join(homedir(), ".cursor/mcp.json");
  const servers = () => JSON.parse(readFileSync(settings, "utf8")).mcpServers;
  const { status, output } = b4work("connect", "cursor");
  assert.equal(status, 0, output);

  // Starts B4Work the way the agent does, says hello and leaves
  const { command, args } = servers().b4work;
  assert.equal(args[0], join(dataDir, "app/b4work.mjs"));
  const params = {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  };
  const agent = spawnSync(command, args, {
    encoding: "utf8",
    env: environment(),
    input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params })}\n`,
    timeout: 20_000,
  });
  assert.equal(agent.status, 0, agent.stderr);
  assert.match(agent.stderr, /connected to live daemon/);
  assert.equal(JSON.parse(agent.stdout).result.serverInfo.version, version);

  assert.equal(b4work("disconnect", "cursor").status, 0);
  assert.deepEqual(servers(), {});
});

test("removing it leaves the data", options, () => {
  // With the installed app itself, as someone would who has the command in their terminal
  const { status, output } = b4work(join(dataDir, "app/b4work.mjs"), "uninstall");
  assert.equal(status, 0, output);
  assert.equal(isRunning(), false);
  assert.equal(startsAtLogin(), false);
  assert.equal(existsSync(join(dataDir, "app")), false);
  const file = join(dataDir, "state.sqlite");
  assert.match(b4work("search", "plants", "--db", file).output, /Water the plants/);
});
