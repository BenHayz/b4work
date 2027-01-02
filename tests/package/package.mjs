// Installs the release the way people do, and tries it out with the Node that runs this file. CI
// does that with the oldest one B4Work supports. Uses nothing but Node and npm.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  displayVersion,
  freePort,
  installWithNpm,
  release,
  environment as releaseEnvironment,
  version,
} from "./support/release.mjs";

let installed;
let command;

before(() => {
  installed = installWithNpm();
  command = installed.command;
});
after(() => installed.remove());

/** With a database of its own, so that the data of whoever runs the tests is left alone. */
const environment = () =>
  releaseEnvironment({ B4WORK_DB_PATH: join(installed.folder, "data.sqlite") });

test("npm sets up the command, which works without a warning", () => {
  const link = join(installed.folder, "node_modules/.bin/b4work");
  const { stdout, stderr } = spawnSync(`"${link}" --version`, {
    encoding: "utf8",
    env: environment(),
    shell: true,
  });
  assert.deepEqual([stdout.trim(), stderr], [`b4work ${displayVersion}`, ""]);
});

test("an old Node gets told which one is needed", () => {
  const pretend = `Object.defineProperty(process, "versions", { value: { node: "20.9.0" } })`;
  const { status, stderr } = spawnSync(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(pretend)}`, command, "serve"],
    { encoding: "utf8", env: environment() },
  );
  assert.equal(status, 1);
  assert.match(stderr, /^B4Work needs Node\.js 22\.18 or newer, and this is 20\.9\.0\./);
});

test("the app starts, shows the web app, lets an agent in and stops", async () => {
  const port = await freePort();
  const app = spawn(process.execPath, [command, "serve", "--port", String(port)], {
    env: environment(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [app.stdout, app.stderr]) {
    stream.on("data", (chunk) => {
      output += chunk;
    });
  }
  try {
    const url = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 20_000;
    let page;
    while (!page) {
      assert.ok(Date.now() < deadline && app.exitCode === null, `It did not start: ${output}`);
      page = await fetch(url).catch(() => new Promise((done) => setTimeout(done, 100)));
    }
    const html = await page.text();
    assert.match(html, /<title>B4Work<\/title>/);
    const script = /<script type="module"[^>]* src="([^"]+)"/.exec(html)[1];
    assert.match((await fetch(url + script)).headers.get("content-type"), /javascript/);

    const answers = await askMcp([
      {
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      },
      { method: "tools/list", params: {} },
    ]);
    assert.equal(answers[0].serverInfo.version, version);
    assert.ok(answers[1].tools.some((tool) => tool.name === "b4work_get_briefing"));
  } finally {
    app.kill();
    await new Promise((done) => (app.exitCode === null ? app.once("exit", done) : done()));
  }
  assert.doesNotMatch(output, /warning/i);
});

/** Sends these requests to `b4work mcp`, which finds the running app by itself. */
async function askMcp(requests) {
  const mcp = spawn(process.execPath, [command, "mcp"], {
    env: environment(),
    stdio: ["pipe", "pipe", "inherit"],
  });
  const answers = [];
  let received = "";
  const done = new Promise((resolve, reject) => {
    mcp.on("error", reject);
    mcp.stdout.on("data", (chunk) => {
      received += chunk;
      const lines = received.split("\n");
      received = lines.pop();
      for (const line of lines) answers.push(JSON.parse(line).result);
      if (answers.length === requests.length) resolve();
    });
  });
  for (const [id, request] of requests.entries()) {
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...request })}\n`);
  }
  await done;
  mcp.kill();
  return answers;
}

test("nothing in it tells where it was built", () => {
  const files = readdirSync(release, { recursive: true, withFileTypes: true });
  const telling = files
    .filter((file) => file.isFile())
    .map((file) => join(file.parentPath, file.name))
    .filter((path) => readFileSync(path, "latin1").includes(homedir()));
  assert.deepEqual(telling, []);
});

test("something uses every file in web/assets", () => {
  const webDir = join(release, "web");
  const assetsDir = join(webDir, "assets");
  const textFile = /\.(?:js|mjs|css|html|json|webmanifest|svg)$/i;
  const assets = readdirSync(assetsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  assert.ok(assets.length > 0, "Expected built assets in web/assets");

  const queue = readdirSync(webDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && textFile.test(entry.name))
    .map((entry) => join(webDir, entry.name));
  const used = new Set();
  while (queue.length > 0) {
    const text = readFileSync(queue.shift(), "utf8");
    for (const name of assets) {
      if (used.has(name) || !text.includes(name)) continue;
      used.add(name);
      if (textFile.test(name)) queue.push(join(assetsDir, name));
    }
  }
  const unused = assets.filter((name) => !used.has(name));
  assert.deepEqual(unused, []);
});
