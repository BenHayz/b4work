import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { getFreePort, makeDataDir } from "../e2e/support/app.mjs";
import { openDesktop, startDesktop, until } from "./support/desktop.mjs";

/** Something that is there instead of B4Work, at `baseUrl`. */
async function startStandIn(t, answer) {
  const folder = makeDataDir(t);
  const server = createServer(answer).listen(0, "127.0.0.1");
  await once(server, "listening");
  folder.cleanups.push(() => {
    server.close();
    server.closeAllConnections();
  });
  return { ...folder, server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test("the app starts B4Work, and again after it stopped", async (t) => {
  const folder = makeDataDir(t);
  const { dbPath } = folder;
  const processId = () => JSON.parse(readFileSync(`${dbPath}.pid`, "utf8")).pid;
  const stop = () => {
    try {
      process.kill(processId(), "SIGKILL");
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ESRCH") throw err;
    }
  };
  folder.cleanups.push(() => {
    try {
      chmodSync(dbPath, 0o600);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  });
  folder.cleanups.push(stop); // It goes on without the app

  const { asked, pageAt } = await startDesktop({ ...folder, port: await getFreePort() });
  const main = await pageAt("/");
  const welcome = main.getByRole("dialog", { name: "Welcome to B4Work" });
  await welcome.waitFor();

  const before = processId();
  stop();
  chmodSync(dbPath, 0); // So that it can't start at first
  await main.reload().catch(() => {});
  await until("the app says what is wrong", async () => (await asked()).length > 0);
  assert.match((await asked())[0], /^B4Work doesn't start: B4Work did not start\. From its log/);
  chmodSync(dbPath, 0o600);
  await welcome.waitFor();
  assert.notEqual(processId(), before);
});

test("the app asks nothing when B4Work is only away for a moment", async (t) => {
  let isAway = true;
  let loaded = false;
  const standIn = await startStandIn(t, (request, response) => {
    if (isAway) request.socket.destroy();
    else {
      response.setHeader("content-type", "text/html").end("B4Work");
      loaded = true;
    }
    isAway = false;
  });
  const { asked, pageAt } = await startDesktop(standIn);
  await until("B4Work loads on retry", () => loaded);
  const main = await pageAt("/");
  await main.getByText("B4Work").waitFor();
  assert.equal(isAway, false);
  assert.deepEqual(await asked(), []);
});

test("someone can quit the app while it's still opening", { timeout: 30_000 }, async (t) => {
  const standIn = await startStandIn(t); // It never answers
  const app = openDesktop(standIn);
  let asked = "";
  app.stdout.on("data", (text) => {
    asked += text;
  });
  await once(standIn.server, "request");
  app.kill(); // The same as ⌘Q
  assert.deepEqual(await once(app, "exit"), [0, null]);
  assert.equal(asked, "");
});

test("the app opens signed in even when new browsers have to enter the key", async (t) => {
  const folder = makeDataDir(t);
  const { dataDir, dbPath } = folder;
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const processId = () => JSON.parse(readFileSync(`${dbPath}.pid`, "utf8")).pid;
  folder.cleanups.push(() => {
    try {
      process.kill(processId(), "SIGKILL");
    } catch {
      // already stopped
    }
  });

  // First launch starts the daemon (creating daemon.token on disk) and turns on requireBrowserToken
  const first = await startDesktop({ ...folder, port });
  const firstMain = await first.pageAt("/");
  await firstMain.getByRole("dialog", { name: "Welcome to B4Work" }).waitFor();

  const token = readFileSync(join(dataDir, "daemon.token"), "utf8").trim();
  const toggleRes = await fetch(`${baseUrl}/api/auth/settings`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ requireBrowserToken: true }),
  });
  assert.equal(toggleRes.status, 200);

  // Confirm a new browser without cookies is NOT signed in automatically
  const bareHome = await fetch(`${baseUrl}/`);
  assert.equal(bareHome.status, 200);
  assert.equal(bareHome.headers.get("set-cookie"), null);
  const bareItems = await fetch(`${baseUrl}/api/items`);
  assert.equal(bareItems.status, 401);

  // Close the first desktop instance and wipe its Electron profile so no prior cookies remain,
  // then launch fresh against the same daemon with requireBrowserToken ON
  await first.app.close();
  rmSync(join(dataDir, "desktop"), { recursive: true, force: true });
  const second = await startDesktop({ ...folder, port });
  const secondMain = await second.pageAt("/");
  await secondMain.getByRole("dialog", { name: "Welcome to B4Work" }).waitFor();
  assert.equal(await secondMain.getByRole("heading", { name: "Open B4Work" }).count(), 0);
});
