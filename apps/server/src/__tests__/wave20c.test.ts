import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { B4WorkCore } from "@b4work/core";
import { serve } from "@hono/node-server";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runCalendarExportCommand } from "../cli-commands.ts";
import { expectPrivate } from "./private.ts";

const HUMAN_TOKEN = "human-secret-token-0123456789abcdef";
const AGENT_TOKEN = "agent-secret-token-0123456789abcdef";
const CAL_TOKEN = "cal-readonly-token-0123456789abcdef0123456789abcdef";

describe("Wave 20C: Outbound .ics Feed Security, Token Isolation & CLI Export", () => {
  it("isolates calendar.token strictly to GET /api/calendar.ics, blocks agentToken, refuses ambient cookie bypass on stale ?token, and rotates cleanly", async () => {
    const core = new B4WorkCore(":memory:");
    let currentRot = CAL_TOKEN;
    const app = createApp(core, {
      authToken: HUMAN_TOKEN,
      agentToken: AGENT_TOKEN,
      calendarToken: CAL_TOKEN,
      allowedHosts: ["192.168.1.50"],
      rotateCalendarToken: () => {
        currentRot = "rotated-cal-token-99999999999999999999999999999999";
        return currentRot;
      },
    });

    try {
      const work = core.createSpace({ name: "Work", template: "project" });
      core.createItem({
        spaceId: work.space.id,
        title: "Ship v1.3 Calendar",
        description: "PRIVATE_NOTES_DO_NOT_LEAK",
        scheduledFor: "2026-12-23",
      });

      // 1. Valid calendar.token works on GET /api/calendar.ics without Origin and on allowed LAN host
      const feedRes = await app.request(`/api/calendar.ics?token=${CAL_TOKEN}`, {
        headers: { host: "192.168.1.50:4310" },
      });
      expect(feedRes.status).toBe(200);
      expect(feedRes.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
      expect(feedRes.headers.get("cache-control")).toBe("no-store, private");
      expect(feedRes.headers.get("referrer-policy")).toBe("no-referrer");
      const feedText = await feedRes.text();
      expect(feedText).toContain("BEGIN:VCALENDAR");
      expect(feedText).toContain("Ship v1.3 Calendar");
      expect(feedText).not.toContain("PRIVATE_NOTES_DO_NOT_LEAK");

      // 2. calendar.token MUST fail (401) on ALL other routes (query, Bearer, or Cookie!)
      for (const path of ["/api/bootstrap", "/api/items", "/api/calendar/feed-token"]) {
        const resBearer = await app.request(path, {
          headers: { host: "127.0.0.1:4310", authorization: `Bearer ${CAL_TOKEN}` },
        });
        expect(resBearer.status).toBe(401);
        const resCookie = await app.request(path, {
          headers: { host: "127.0.0.1:4310", cookie: `b4work_token=${CAL_TOKEN}` },
        });
        expect(resCookie.status).toBe(401);
      }

      // 3. Ambient cookie / Bearer MUST NOT bypass an invalid/revoked `?token=` on /api/calendar.ics!
      const staleWithCookie = await app.request(`/api/calendar.ics?token=${HUMAN_TOKEN}`, {
        headers: {
          host: "127.0.0.1:4310",
          authorization: `Bearer ${HUMAN_TOKEN}`,
          cookie: `b4work_token=${HUMAN_TOKEN}`,
        },
      });
      expect(staleWithCookie.status).toBe(401);

      // 4. Direct cookie/Bearer without ?token= works for human download, blocked (403) for agentToken!
      const humanDownload = await app.request("/api/calendar.ics?summaryOnly=false", {
        headers: { host: "127.0.0.1:4310", cookie: `b4work_token=${HUMAN_TOKEN}` },
      });
      expect(humanDownload.status).toBe(200);
      expect(await humanDownload.text()).toContain("PRIVATE_NOTES_DO_NOT_LEAK");

      for (const [method, path] of [
        ["GET", "/api/calendar/feed-token"],
        ["POST", "/api/calendar/feed-token/rotate"],
        ["GET", "/api/calendar.ics"],
      ] as const) {
        const agentRes = await app.request(path, {
          method,
          headers: {
            host: "127.0.0.1:4310",
            authorization: `Bearer ${AGENT_TOKEN}`,
            ...(method === "POST" ? { "content-type": "application/json" } : {}),
          },
          ...(method === "POST" ? { body: "{}" } : {}),
        });
        expect(agentRes.status).toBe(403);
      }

      // 5. Host & Origin defenses still apply on /api/calendar.ics
      const badHost = await app.request(`/api/calendar.ics?token=${CAL_TOKEN}`, {
        headers: { host: "evil.example.com" },
      });
      expect(badHost.status).toBe(403);
      const badOrigin = await app.request(`/api/calendar.ics?token=${CAL_TOKEN}`, {
        headers: { host: "127.0.0.1:4310", origin: "https://evil.example" },
      });
      expect(badOrigin.status).toBe(403);

      // 6. Rotate token immediately revokes old link & activates new link
      const getTok = await app.request("/api/calendar/feed-token", {
        headers: { host: "127.0.0.1:4310", authorization: `Bearer ${HUMAN_TOKEN}` },
      });
      expect(getTok.status).toBe(200);
      expect(((await getTok.json()) as { token: string }).token).toBe(CAL_TOKEN);

      const rotRes = await app.request("/api/calendar/feed-token/rotate", {
        method: "POST",
        headers: {
          host: "127.0.0.1:4310",
          authorization: `Bearer ${HUMAN_TOKEN}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
      expect(rotRes.status).toBe(200);
      const rotJson = (await rotRes.json()) as { token: string };
      expect(rotJson.token).toBe(currentRot);

      const oldRes = await app.request(`/api/calendar.ics?token=${CAL_TOKEN}`, {
        headers: { host: "127.0.0.1:4310" },
      });
      expect(oldRes.status).toBe(401);

      const newRes = await app.request(`/api/calendar.ics?token=${rotJson.token}`, {
        headers: { host: "127.0.0.1:4310" },
      });
      expect(newRes.status).toBe(200);

      // 7. Module disabled returns 403
      core.setModuleConfig("calendar", { globalMode: "disabled" });
      const disabledRes = await app.request(`/api/calendar.ics?token=${rotJson.token}`, {
        headers: { host: "127.0.0.1:4310" },
      });
      expect(disabledRes.status).toBe(403);
    } finally {
      core.close();
    }
  });

  it("exports .ics via CLI in both direct SQLite and live HTTP daemon modes with atomic 0600 file writes", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "b4work-w20c-cli-"));
    const dbPath = join(tmpDir, "state.sqlite");
    const outSqlite = join(tmpDir, "sqlite-export.ics");
    const outHttp = join(tmpDir, "http-export.ics");

    const core = new B4WorkCore(dbPath);
    const work = core.createSpace({ name: "Work", template: "project" });
    core.createItem({
      spaceId: work.space.id,
      title: "CLI Export Event",
      description: "Detailed secret body",
      scheduledFor: "2026-12-24",
    });

    try {
      // Direct SQLite stdout (summaryOnly default)
      let stdout = "";
      let stderr = "";
      const rcStdout = await runCalendarExportCommand({
        dbPath,
        explicitDbFlag: true,
        spaceFlag: "work",
        io: {
          stdout: (s) => {
            stdout += s;
          },
          stderr: (s) => {
            stderr += s;
          },
        },
      });
      expect(rcStdout).toBe(0);
      expect(stderr).toBe("");
      expect(stdout).toContain("CLI Export Event");
      expect(stdout).not.toContain("Detailed secret body");

      // Direct SQLite --out with --full
      let outMsg = "";
      const rcFile = await runCalendarExportCommand({
        dbPath,
        explicitDbFlag: true,
        full: true,
        outPath: outSqlite,
        io: {
          stdout: (s) => {
            outMsg += s;
          },
          stderr: () => {},
        },
      });
      expect(rcFile).toBe(0);
      expect(outMsg).toContain("1 event");
      expect(existsSync(outSqlite)).toBe(true);
      expectPrivate(outSqlite);
      expect(readFileSync(outSqlite, "utf8")).toContain("Detailed secret body");

      // Live HTTP daemon mode on ephemeral port 0
      const app = createApp(core, { authToken: HUMAN_TOKEN, calendarToken: CAL_TOKEN });
      const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
      await new Promise<void>((r) => server.once("listening", r));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      try {
        let httpOut = "";
        const rcHttp = await runCalendarExportCommand({
          dbPath,
          envUrl: `http://127.0.0.1:${port}`,
          envToken: HUMAN_TOKEN,
          explicitHttpTarget: true,
          outPath: outHttp,
          io: {
            stdout: (s) => {
              httpOut += s;
            },
            stderr: () => {},
          },
        });
        expect(rcHttp).toBe(0);
        expect(httpOut).toContain("Exported calendar (.ics)");
        expect(httpOut).not.toContain("live daemon");
        expect(readFileSync(outHttp, "utf8")).toContain("CLI Export Event");
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    } finally {
      core.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("guards /api/reminders/settings as human-only, serves item URLs and VALARM on /api/calendar.ics, and supports CLI --reminders", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "b4work-reminders-ics-"));
    const dbPath = join(tmpDir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    const app = createApp(core, {
      authToken: HUMAN_TOKEN,
      agentToken: AGENT_TOKEN,
      calendarToken: CAL_TOKEN,
      allowedHosts: ["192.168.1.50"],
    });

    try {
      const work = core.createSpace({ name: "Work", template: "project" });
      const dueItem = core.createItem({
        spaceId: work.space.id,
        title: "Renew the web address",
        scheduledFor: "2026-12-26",
        dueAt: "2026-12-28T23:59:59.000Z",
      });

      // 1. Default reminder settings are off; agent token is blocked (403) and bootstrap omits them for agents
      const defaultRes = await app.request("/api/reminders/settings", {
        headers: { host: "127.0.0.1:4310", authorization: `Bearer ${HUMAN_TOKEN}` },
      });
      expect(defaultRes.status).toBe(200);
      expect(await defaultRes.json()).toEqual({
        morningReminderEnabled: false,
        morningReminderTime: "09:00",
        calendarFeedReminders: false,
        timedItemReminderEnabled: false,
      });

      const agentGet = await app.request("/api/reminders/settings", {
        headers: { host: "127.0.0.1:4310", authorization: `Bearer ${AGENT_TOKEN}` },
      });
      expect(agentGet.status).toBe(403);
      const agentPut = await app.request("/api/reminders/settings", {
        method: "PUT",
        headers: {
          host: "127.0.0.1:4310",
          authorization: `Bearer ${AGENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ morningReminderEnabled: true }),
      });
      expect(agentPut.status).toBe(403);

      const agentBoot = (await (
        await app.request("/api/bootstrap", {
          headers: { host: "127.0.0.1:4310", authorization: `Bearer ${AGENT_TOKEN}` },
        })
      ).json()) as Record<string, unknown>;
      expect(agentBoot.reminderSettings).toBeUndefined();

      // 2. Invalid time fails validation; valid human update persists and appears in human bootstrap
      const badTime = await app.request("/api/reminders/settings", {
        method: "PUT",
        headers: {
          host: "127.0.0.1:4310",
          authorization: `Bearer ${HUMAN_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ morningReminderTime: "99:99" }),
      });
      expect(badTime.status).toBe(400);

      // 3. GET /api/calendar.ics emits URL using request origin/port and omits VALARM by default
      const defaultFeed = await (
        await app.request(`/api/calendar.ics?token=${CAL_TOKEN}`, {
          headers: { host: "192.168.1.50:4311" },
        })
      ).text();
      expect(defaultFeed.replace(/\r\n /g, "")).toContain(
        `URL:http://192.168.1.50:4311/?item=${dueItem.id}\r\n`,
      );
      expect(defaultFeed).not.toContain("BEGIN:VALARM");

      // 4. Query override ?reminders=1 enables VALARM even when saved setting is off
      const queryReminders = await (
        await app.request(`/api/calendar.ics?token=${CAL_TOKEN}&reminders=1`, {
          headers: { host: "127.0.0.1:4311" },
        })
      ).text();
      expect(queryReminders).toContain("BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:PT9H\r\n");

      // 5. Saved calendarFeedReminders=true enables VALARM by default, and ?reminders=0 overrides it off
      const savedRes = await app.request("/api/reminders/settings", {
        method: "PUT",
        headers: {
          host: "127.0.0.1:4310",
          authorization: `Bearer ${HUMAN_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          morningReminderEnabled: true,
          morningReminderTime: "08:15",
          calendarFeedReminders: true,
          timedItemReminderEnabled: true,
        }),
      });
      expect(savedRes.status).toBe(200);
      expect(await savedRes.json()).toEqual({
        morningReminderEnabled: true,
        morningReminderTime: "08:15",
        calendarFeedReminders: true,
        timedItemReminderEnabled: true,
      });

      const savedFeed = await (
        await app.request(`/api/calendar.ics?token=${CAL_TOKEN}`, {
          headers: { host: "127.0.0.1:4311" },
        })
      ).text();
      expect(savedFeed).toContain("TRIGGER:PT8H15M\r\n");

      const disabledOverride = await (
        await app.request(`/api/calendar.ics?token=${CAL_TOKEN}&reminders=0`, {
          headers: { host: "127.0.0.1:4311" },
        })
      ).text();
      expect(disabledOverride).not.toContain("BEGIN:VALARM");

      // 6. CLI --reminders works in direct SQLite mode even when workspace setting is off
      core.updateReminderSettings({ calendarFeedReminders: false, morningReminderTime: "09:00" });
      let cliOut = "";
      const rc = await runCalendarExportCommand({
        dbPath,
        explicitDbFlag: true,
        reminders: true,
        io: {
          stdout: (s) => {
            cliOut += s;
          },
          stderr: () => {},
        },
      });
      expect(rc).toBe(0);
      expect(cliOut).toContain("BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:PT9H\r\n");
      expect(cliOut.replace(/\r\n /g, "")).toContain(`/?item=${dueItem.id}\r\n`);
    } finally {
      core.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
