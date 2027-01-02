import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AboutPayload,
  B4WORK_VERSION,
  formatDisplayVersion,
  isNewerVersion,
} from "@b4work/contracts";
import { B4WorkCore, createSqliteBackup, getBackupsDir, listBackups } from "@b4work/core";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { currentDisplayVersion, readBuildInfo } from "../buildInfo.ts";
import { appCommands } from "../cli-app.ts";
import { inspectWorkspaceHealth, runDoctorCommand } from "../cli-commands.ts";

const HUMAN_TOKEN = "human-token-issue67-012345";
const AGENT_TOKEN = "agent-token-issue67-012345";

const tempDirs: string[] = [];
function makeTempDir(prefix = "b4work-issue67-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Issue #67 server, core, and CLI fixes", () => {
  it("Item 1: openFirst orders both Done and Canceled items newest-first while keeping open items in manual order", () => {
    let now = new Date("2026-12-20T09:00:00.000Z");
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const { space, statuses } = core.createSpace({ name: "Workshop", template: "project" });
      const todo = statuses.find((s) => s.group === "todo");
      const done = statuses.find((s) => s.group === "done");
      const canceled = statuses.find((s) => s.group === "canceled");
      if (!todo || !done || !canceled) throw new Error("Missing statuses");

      const openFirst = core.createItem({
        title: "Open 1",
        spaceId: space.id,
        statusId: todo.id,
        position: "a0",
      });
      const openSecond = core.createItem({
        title: "Open 2",
        spaceId: space.id,
        statusId: todo.id,
        position: "a1",
      });
      const doneOld = core.createItem({
        title: "Done old",
        spaceId: space.id,
        statusId: todo.id,
        position: "a0",
      });
      const doneNew = core.createItem({
        title: "Done new",
        spaceId: space.id,
        statusId: todo.id,
        position: "z9",
      });
      const cancelOld = core.createItem({
        title: "Canceled old",
        spaceId: space.id,
        statusId: todo.id,
        position: "a0",
      });
      const cancelNew = core.createItem({
        title: "Canceled new",
        spaceId: space.id,
        statusId: todo.id,
        position: "z9",
      });

      now = new Date("2026-12-21T10:00:00.000Z");
      core.updateItem(doneOld.id, { statusId: done.id });
      now = new Date("2026-12-21T12:00:00.000Z");
      core.updateItem(cancelOld.id, { statusId: canceled.id });
      now = new Date("2026-12-22T10:00:00.000Z");
      core.updateItem(doneNew.id, { statusId: done.id });
      now = new Date("2026-12-22T12:00:00.000Z");
      core.updateItem(cancelNew.id, { statusId: canceled.id });

      const listed = core.listItems({ spaceId: space.id, openFirst: true });
      const openTitles = listed.filter((i) => i.statusId === todo.id).map((i) => i.title);
      const doneTitles = listed.filter((i) => i.statusId === done.id).map((i) => i.title);
      const canceledTitles = listed.filter((i) => i.statusId === canceled.id).map((i) => i.title);

      expect(openTitles).toEqual([openFirst.title, openSecond.title]);
      expect(doneTitles).toEqual(["Done new", "Done old"]);
      expect(canceledTitles).toEqual(["Canceled new", "Canceled old"]);
    } finally {
      core.close();
    }
  });

  it("Item 3: shows dev build commit and date in /api/health, /api/about, doctor, and status while keeping semver clean", async () => {
    const dir = makeTempDir("b4work-buildinfo-");
    const manifestPath = join(dir, "package.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        name: "b4work",
        version: B4WORK_VERSION,
        b4workBuild: { commit: "da8704c", date: "2026-12-25" },
      }),
    );

    const parsed = readBuildInfo(manifestPath);
    expect(parsed).toEqual({ commit: "da8704c", date: "2026-12-25" });
    expect(currentDisplayVersion(parsed)).toBe(`${B4WORK_VERSION} (da8704c, Dec 25)`);
    expect(formatDisplayVersion(B4WORK_VERSION, null)).toBe(B4WORK_VERSION);
    expect(isNewerVersion("9.9.0", B4WORK_VERSION)).toBe(true);

    // Tagged release manifest without b4workBuild returns null
    const releaseManifestPath = join(dir, "release-package.json");
    writeFileSync(releaseManifestPath, JSON.stringify({ name: "b4work", version: B4WORK_VERSION }));
    expect(readBuildInfo(releaseManifestPath)).toBeNull();

    // Doctor first line & JSON report
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    const app = createApp(core, {
      authToken: HUMAN_TOKEN,
      agentToken: AGENT_TOKEN,
      buildInfo: parsed,
    });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const healthRes = await app.request("/api/health", {
        headers: { authorization: `Bearer ${HUMAN_TOKEN}` },
      });
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        version: string;
        build?: { commit: string; date: string };
      };
      expect(health.version).toBe(B4WORK_VERSION);
      expect(health.build).toEqual({ commit: "da8704c", date: "2026-12-25" });

      const aboutRes = await app.request("/api/about", {
        headers: { authorization: `Bearer ${HUMAN_TOKEN}` },
      });
      expect(aboutRes.status).toBe(200);
      const about = (await aboutRes.json()) as AboutPayload;
      expect(about.version).toBe(B4WORK_VERSION);
      expect(about.build).toEqual({ commit: "da8704c", date: "2026-12-25" });

      // `b4work doctor` first line shows version + commit + date
      let doctorOut = "";
      runDoctorCommand({
        dbPath,
        buildInfo: parsed,
        io: { stdout: (chunk) => (doctorOut += chunk), stderr: () => {} },
      });
      expect(doctorOut.split("\n")[0]).toBe(
        `B4Work ${B4WORK_VERSION} (da8704c, Dec 25) — ${dbPath}`,
      );

      const doctorJsonReport = inspectWorkspaceHealth(dbPath, new Date(), { buildInfo: parsed });
      expect(doctorJsonReport.version).toBe(B4WORK_VERSION);
      expect(doctorJsonReport.build).toEqual({ commit: "da8704c", date: "2026-12-25" });

      // Release build doctor first line shows clean semver without parenthetical
      let releaseDoctorOut = "";
      runDoctorCommand({
        dbPath,
        buildInfo: null,
        io: { stdout: (chunk) => (releaseDoctorOut += chunk), stderr: () => {} },
      });
      expect(releaseDoctorOut.split("\n")[0]).toBe(`B4Work ${B4WORK_VERSION} — ${dbPath}`);

      // `b4work status` text & JSON
      const prevToken = process.env.B4WORK_TOKEN;
      process.env.B4WORK_TOKEN = HUMAN_TOKEN;
      try {
        const lines: string[] = [];
        const online = await appCommands(dbPath, (line) => lines.push(line)).status({
          url: baseUrl,
        });
        expect(online).toBe(true);
        expect(lines[0]).toBe(
          `B4Work ${B4WORK_VERSION} (da8704c, Dec 25) is running at ${baseUrl}`,
        );

        const jsonLines: string[] = [];
        const onlineJson = await appCommands(dbPath, (line) => jsonLines.push(line)).status({
          url: baseUrl,
          json: true,
        });
        expect(onlineJson).toBe(true);
        expect(JSON.parse(jsonLines.join("\n"))).toMatchObject({
          online: true,
          version: B4WORK_VERSION,
          build: { commit: "da8704c", date: "2026-12-25" },
        });
      } finally {
        if (prevToken === undefined) delete process.env.B4WORK_TOKEN;
        else process.env.B4WORK_TOKEN = prevToken;
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      core.close();
    }
  });

  it("Item 4: all eight odd HTTP requests return 400 VALIDATION instead of 500 Internal server error", async () => {
    const core = new B4WorkCore(":memory:");
    const app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
    const headers = {
      authorization: `Bearer ${HUMAN_TOKEN}`,
      "content-type": "application/json",
    };
    try {
      const { space } = core.createSpace({ name: "Lab" });
      const item = core.createItem({ title: "Seed", spaceId: space.id });
      const page = core.createPage({ title: "Doc", spaceId: space.id });

      const cases: Array<[string, string, string, unknown?]> = [
        ["items offset=1e21", "GET", "/api/items?offset=1e21"],
        ["pages offset=1e21", "GET", "/api/pages?offset=1e21"],
        ["weekly-review date=9999-12-31", "GET", "/api/weekly-review?date=9999-12-31"],
        [
          "create item meta:null",
          "POST",
          "/api/items",
          { title: "X", spaceId: space.id, meta: null },
        ],
        ["update item meta:null", "PATCH", `/api/items/${item.id}`, { meta: null }],
        ["update space settings:null", "PATCH", `/api/spaces/${space.id}`, { settings: null }],
        [
          "create item parentId:''",
          "POST",
          "/api/items",
          { title: "X", spaceId: space.id, parentId: "" },
        ],
        [
          "create page linkedItemId:''",
          "POST",
          "/api/pages",
          { title: "P", spaceId: space.id, linkedItemId: "" },
        ],
        ["update item parentId:''", "PATCH", `/api/items/${item.id}`, { parentId: "" }],
        ["update page linkedItemId:''", "PATCH", `/api/pages/${page.id}`, { linkedItemId: "" }],
      ];

      for (const [label, method, url, body] of cases) {
        const res = await app.request(url, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        expect(res.status, label).toBe(400);
        const payload = (await res.json()) as { code?: string };
        expect(payload.code, label).toBe("VALIDATION");
      }

      // Direct core calls also reject empty parentId / linkedItemId with VALIDATION (never raw SQLite FK error)
      expect(() =>
        core.createItem({ title: "Bad parent", spaceId: space.id, parentId: "" }),
      ).toThrow(/Parent item ID cannot be empty/);
      expect(() =>
        core.createPage({ title: "Bad link", spaceId: space.id, linkedItemId: "" }),
      ).toThrow(/Linked item ID cannot be empty/);
    } finally {
      core.close();
    }
  });

  it("Item 9: deduplicates rapid unchanged backups within 5s without creating -1.sqlite or evicting earlier backups", async () => {
    const dir = makeTempDir("b4work-backup-dedup-");
    const dbPath = join(dir, "state.sqlite");
    let now = new Date(2026, 11, 25, 9, 0, 0);
    const core = new B4WorkCore(dbPath, { clock: () => now });
    const app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
    const headers = {
      authorization: `Bearer ${HUMAN_TOKEN}`,
      "content-type": "application/json",
    };
    try {
      // Morning backup + midday backup (so 2 slots on this day are already filled)
      core.createItem({ title: "Morning work" });
      const morning = createSqliteBackup(core);

      now = new Date(2026, 11, 25, 14, 0, 0);
      core.createItem({ title: "Afternoon work" });
      const afternoon = createSqliteBackup(core);

      // Evening backup via POST /api/backups, followed 200ms later by a duplicate click
      now = new Date(2026, 11, 25, 22, 17, 15, 100);
      core.createItem({ title: "Evening work" });
      const res1 = await app.request("/api/backups", { method: "POST", headers, body: "{}" });
      expect(res1.status).toBe(201);
      const body1 = (await res1.json()) as { backup: { filename: string } };

      now = new Date(2026, 11, 25, 22, 17, 15, 300);
      const res2 = await app.request("/api/backups", { method: "POST", headers, body: "{}" });
      expect(res2.status).toBe(201);
      const body2 = (await res2.json()) as { backup: { filename: string } };

      // Returned the first backup, created NO -1.sqlite duplicate, and preserved the afternoon backup!
      expect(body2.backup.filename).toBe(body1.backup.filename);
      const backupsDir = getBackupsDir(dbPath);
      expect(backupsDir).not.toBeNull();
      expect(
        existsSync(
          join(backupsDir as string, body1.backup.filename.replace(".sqlite", "-1.sqlite")),
        ),
      ).toBe(false);
      expect(listBackups(dbPath).map((b) => b.filename)).toEqual([
        body1.backup.filename,
        afternoon.filename,
        morning.filename,
      ]);

      // If something DOES change in the DB within 5 seconds, a new backup IS created
      now = new Date(2026, 11, 25, 22, 17, 17, 0);
      core.createItem({ title: "Changed 2s later" });
      const changed = createSqliteBackup(core);
      expect(changed.filename).not.toBe(body1.backup.filename);

      // After >5 seconds with no changes, a new backup IS created
      now = new Date(2026, 11, 25, 22, 17, 25, 0);
      const later = createSqliteBackup(core);
      expect(later.filename).not.toBe(changed.filename);
    } finally {
      core.close();
    }
  });
});
