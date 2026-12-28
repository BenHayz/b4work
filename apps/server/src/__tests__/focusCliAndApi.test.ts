import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { B4WorkCore } from "@b4work/core";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runFocusCommand } from "../cli-commands.ts";
import { startRoutineScheduler } from "../scheduler.ts";

const HUMAN_TOKEN = "focus115-human-token-1234567890";
const AGENT_TOKEN = "focus115-agent-token-0987654321";

const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "b4work-focus115-"));
  tempDirs.push(dir);
  return join(dir, "state.sqlite");
}

function makeCaptureIo() {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: (s: string) => {
        out += s;
      },
      stderr: (s: string) => {
        err += s;
      },
    },
    out: () => out,
    err: () => err,
    reset: () => {
      out = "";
      err = "";
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Focus pause, overtime, and open-ended HTTP API, scheduler, and CLI (#115)", () => {
  it("handles HTTP pause/resume/check-in, blocks agent tokens, and settles forgotten paused timers", async () => {
    let now = new Date("2026-12-22T10:00:00.000Z");
    const advanceMin = (mins: number) => {
      now = new Date(now.getTime() + mins * 60_000);
    };
    const core = new B4WorkCore(":memory:", { clock: () => now });
    const app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });

    const humanHeaders = {
      authorization: `Bearer ${HUMAN_TOKEN}`,
      "content-type": "application/json",
    };
    const agentHeaders = {
      authorization: `Bearer ${AGENT_TOKEN}`,
      "content-type": "application/json",
    };

    try {
      // Start an open-ended session over HTTP
      const startRes = await app.request("/api/focus/start", {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({ plannedMinutes: null, label: "Open HTTP work" }),
      });
      expect(startRes.status).toBe(201);
      const { session } = (await startRes.json()) as {
        session: { id: string; plannedMinutes: number | null };
      };
      expect(session.plannedMinutes).toBeNull();

      // Agent token cannot pause, resume, or check-in
      for (const action of ["pause", "resume", "check-in"]) {
        const denied = await app.request(`/api/focus/${session.id}/${action}`, {
          method: "POST",
          headers: agentHeaders,
          body: "{}",
        });
        expect(denied.status).toBe(403);
      }

      // Pause -> Resume -> Check-in -> Complete
      advanceMin(15);
      const pauseRes = await app.request(`/api/focus/${session.id}/pause`, {
        method: "POST",
        headers: humanHeaders,
        body: "{}",
      });
      expect(pauseRes.status).toBe(200);
      expect(((await pauseRes.json()) as { session: { status: string } }).session.status).toBe(
        "paused",
      );

      advanceMin(10);
      const resumeRes = await app.request(`/api/focus/${session.id}/resume`, {
        method: "POST",
        headers: humanHeaders,
        body: "{}",
      });
      expect(resumeRes.status).toBe(200);
      const resumed = (
        (await resumeRes.json()) as { session: { status: string; pausedMs: number } }
      ).session;
      expect(resumed.status).toBe("running");
      expect(resumed.pausedMs).toBe(10 * 60_000);

      advanceMin(170);
      const checkInRes = await app.request(`/api/focus/${session.id}/check-in`, {
        method: "POST",
        headers: humanHeaders,
        body: "{}",
      });
      expect(checkInRes.status).toBe(200);
      expect(
        ((await checkInRes.json()) as { session: { checkedInAt: string | null } }).session
          .checkedInAt,
      ).toBe(now.toISOString());

      // Cancel and test forgotten paused timer settlement via scheduler and GET /api/focus
      await app.request(`/api/focus/${session.id}/cancel`, {
        method: "POST",
        headers: humanHeaders,
        body: "{}",
      });

      const forgotten = core.startFocusSession({ plannedMinutes: 25, label: "Left on hold" });
      advanceMin(12);
      core.pauseFocusSession(forgotten.id);
      advanceMin(245); // 4h 5m paused

      const scheduler = startRoutineScheduler(core, { intervalMs: 60_000 });
      try {
        await scheduler.tickNow();
      } finally {
        scheduler.stop();
      }
      expect(core.getActiveFocusSession()).toBeNull();
      const focusRes = await app.request("/api/focus?date=2026-12-22", { headers: humanHeaders });
      expect(focusRes.status).toBe(200);
      const focusBody = (await focusRes.json()) as {
        active: unknown;
        todayMinutes: number;
      };
      expect(focusBody.active).toBeNull();
      expect(focusBody.todayMinutes).toBe(12);
    } finally {
      core.close();
    }
  });

  it("supports CLI `focus start --open`, `pause`, `resume`, `status`, and `complete --minutes` in SQLite and HTTP modes", async () => {
    const dbPath = makeTempDb();
    const seed = new B4WorkCore(dbPath);
    seed.close();

    const cap = makeCaptureIo();

    // 1. Direct SQLite mode: start --open -> pause -> status -> resume -> complete --minutes 70
    expect(
      await runFocusCommand({
        subcommand: "start",
        openEnded: true,
        label: "Open CLI session",
        dbPath,
        explicitDbFlag: true,
        io: cap.io,
      }),
    ).toBe(0);
    expect(cap.out()).toContain('Started open-ended focus timer: "Open CLI session".');

    cap.reset();
    expect(
      await runFocusCommand({
        subcommand: "pause",
        dbPath,
        explicitDbFlag: true,
        io: cap.io,
      }),
    ).toBe(0);
    expect(cap.out()).toContain('Paused focus timer "Open CLI session"');

    cap.reset();
    expect(
      await runFocusCommand({
        subcommand: "status",
        dbPath,
        explicitDbFlag: true,
        io: cap.io,
      }),
    ).toBe(0);
    expect(cap.out()).toContain('Focus timer paused: "Open CLI session"');
    expect(cap.out()).toContain("until you stop");

    cap.reset();
    expect(
      await runFocusCommand({
        subcommand: "resume",
        dbPath,
        explicitDbFlag: true,
        io: cap.io,
      }),
    ).toBe(0);
    expect(cap.out()).toContain('Resumed focus timer "Open CLI session".');

    cap.reset();
    expect(
      await runFocusCommand({
        subcommand: "complete",
        minutes: 70,
        note: "Deep work overtime",
        dbPath,
        explicitDbFlag: true,
        json: true,
        io: cap.io,
      }),
    ).toBe(0);
    const doneSql = JSON.parse(cap.out()) as {
      session: { actualMinutes: number; plannedMinutes: number | null; note: string };
    };
    expect(doneSql.session.actualMinutes).toBe(70);
    expect(doneSql.session.plannedMinutes).toBeNull();
    expect(doneSql.session.note).toBe("Deep work overtime");

    // 2. Live HTTP daemon mode on ephemeral port :0
    const liveCore = new B4WorkCore(dbPath);
    const liveApp = createApp(liveCore, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
    const server = serve({ fetch: liveApp.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const httpConn = {
        dbPath,
        envUrl: `http://127.0.0.1:${port}`,
        envToken: HUMAN_TOKEN,
        io: cap.io,
      };

      cap.reset();
      expect(
        await runFocusCommand({
          subcommand: "start",
          openEnded: true,
          label: "HTTP open session",
          ...httpConn,
        }),
      ).toBe(0);
      expect(cap.out()).toContain('Started open-ended focus timer: "HTTP open session".');

      cap.reset();
      expect(await runFocusCommand({ subcommand: "pause", ...httpConn })).toBe(0);
      expect(cap.out()).toContain('Paused focus timer "HTTP open session"');

      cap.reset();
      expect(await runFocusCommand({ subcommand: "resume", ...httpConn })).toBe(0);
      expect(cap.out()).toContain('Resumed focus timer "HTTP open session".');

      cap.reset();
      expect(
        await runFocusCommand({
          subcommand: "complete",
          minutes: 45,
          note: "Done via HTTP",
          json: true,
          ...httpConn,
        }),
      ).toBe(0);
      const doneHttp = JSON.parse(cap.out()) as {
        session: { actualMinutes: number; note: string };
      };
      expect(doneHttp.session.actualMinutes).toBe(45);
      expect(doneHttp.session.note).toBe("Done via HTTP");
    } finally {
      server.close();
      liveCore.close();
    }
  });
});
