import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { B4WORK_VERSION } from "@b4work/contracts";
import { B4WorkCore, createSqliteBackup } from "@b4work/core";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import {
  inspectWorkspaceHealth,
  runAddCommand,
  runDoctorCommand,
  runDoneCommand,
  runFocusCommand,
  runInboxCommand,
  runLogCommand,
  runProposalsCommand,
  runReplyCommand,
  runSearchCommand,
  runShowCommand,
  runTodayCommand,
  runUndoCommand,
} from "../cli-commands.ts";

function makeCaptureIo() {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: (t: string) => {
        out += t;
      },
      stderr: (t: string) => {
        err += t;
      },
    },
    getOut: () => out,
    getErr: () => err,
  };
}

function makeIo() {
  const cap = makeCaptureIo();
  return { io: cap.io, stdout: cap.getOut, stderr: cap.getErr };
}

describe("B4Work CLI Power Commands (today, add, doctor)", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "b4work-cli-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs `today` and `add` against SQLite with natural-language parsing, flag overrides, and unknown-space errors", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    const work = core.createSpace({ name: "Work", template: "project" });
    core.createItem({
      spaceId: work.space.id,
      title: "Answer architecture review",
      waitingOn: "me",
      waitingNote: "Approve schema",
    });
    core.createProposal({
      kind: "command",
      commandId: "items.create",
      title: "Queue follow-up",
      payload: { title: "Follow up" },
      tainted: true,
    });
    core.close();

    // 1. `add` parses #work, tomorrow, p1, @me
    const capAdd = makeCaptureIo();
    const addCode = await runAddCommand({
      rawText: "Ship v0.3 release #work tomorrow p1 @me",
      dbPath,
      explicitDbFlag: true,
      todayKeyOverride: "2026-12-21",
      io: capAdd.io,
    });
    expect(addCode).toBe(0);
    expect(capAdd.getOut()).toMatch(/Added \[[0-9a-f]{6}\] "Ship v0\.3 release"/);
    expect(capAdd.getOut()).not.toContain("direct SQLite");

    // 2. Explicit --today and --priority flags override parsed tokens
    const capOverride = makeCaptureIo();
    const overrideCode = await runAddCommand({
      rawText: "Review budget tomorrow p4",
      spaceFlag: "work",
      todayFlag: true,
      priorityFlag: "p2",
      json: true,
      dbPath,
      explicitDbFlag: true,
      todayKeyOverride: "2026-12-21",
      io: capOverride.io,
    });
    expect(overrideCode).toBe(0);
    const addedJson = JSON.parse(capOverride.getOut()) as {
      item: { title: string; spaceId: string; scheduledFor: string; priority: string };
      source: string;
    };
    expect(addedJson.source).toBe("sqlite");
    expect(addedJson.item.title).toBe("Review budget");
    expect(addedJson.item.spaceId).toBe(work.space.id);
    expect(addedJson.item.scheduledFor).toBe("2026-12-21");
    expect(addedJson.item.priority).toBe("high");

    // 3. Unknown --space fails non-zero without silently misfiling
    const capBadSpace = makeCaptureIo();
    const badSpaceCode = await runAddCommand({
      rawText: "Orphan task",
      spaceFlag: "nonexistent",
      dbPath,
      explicitDbFlag: true,
      io: capBadSpace.io,
    });
    expect(badSpaceCode).toBe(1);
    expect(capBadSpace.getErr()).toContain('There is no Space called "nonexistent"');
    expect(capBadSpace.getErr()).toContain("Work");
    expect(capBadSpace.getErr()).toContain('(or "none")');

    // 4. `today` prints what needs you, today's plan and the approvals that wait (text + JSON)
    const capToday = makeCaptureIo();
    const todayCode = await runTodayCommand({
      dateKey: "2026-12-21",
      dbPath,
      explicitDbFlag: true,
      io: capToday.io,
    });
    expect(todayCode).toBe(0);
    expect(capToday.getOut()).toContain("Answer architecture review");
    expect(capToday.getOut()).toContain("Review budget");
    expect(capToday.getOut()).toContain("Queue follow-up");
    expect(capToday.getOut()).toContain("Approvals waiting (1)");
    expect(capToday.getOut()).toContain("[based on text from outside]");

    const capTodayJson = makeCaptureIo();
    const todayJsonCode = await runTodayCommand({
      dateKey: "2026-12-21",
      json: true,
      dbPath,
      explicitDbFlag: true,
      io: capTodayJson.io,
    });
    expect(todayJsonCode).toBe(0);
    const parsedToday = JSON.parse(capTodayJson.getOut()) as {
      summary: { needsMeItems: unknown[]; scheduledItems: unknown[] };
      pendingProposals: unknown[];
    };
    expect(parsedToday.summary.needsMeItems.length).toBeGreaterThanOrEqual(2);
    expect(parsedToday.summary.scheduledItems.length).toBeGreaterThanOrEqual(1);
    expect(parsedToday.pendingProposals).toHaveLength(1);
  });

  it("uses live HTTP daemon (updating live SSE listeners) when running and falls back cleanly when offline", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.sqlite");
    const token = "cli-live-daemon-token-1234567890";
    writeFileSync(join(dir, "daemon.token"), `${token}\n`, { mode: 0o600 });

    const core = new B4WorkCore(dbPath);
    const seenEvents: string[] = [];
    core.onEvent((ev) => seenEvents.push(ev.action));
    const app = createApp(core, { authToken: token });
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolveReady) => server.once("listening", resolveReady));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const capHttp = makeCaptureIo();
      const code = await runAddCommand({
        rawText: "Captured over live HTTP today",
        dbPath,
        explicitDbFlag: false,
        explicitHttpTarget: true,
        host: "127.0.0.1",
        port: String(port),
        io: capHttp.io,
      });
      expect(code).toBe(0);
      expect(capHttp.getOut()).not.toContain("live daemon");
      expect(seenEvents).toContain("item.created");

      const capHttpSpaceNone = makeCaptureIo();
      expect(
        await runAddCommand({
          rawText: 'Read "Dune" by Friday',
          spaceFlag: "none",
          dbPath,
          explicitDbFlag: false,
          explicitHttpTarget: true,
          host: "127.0.0.1",
          port: String(port),
          json: true,
          io: capHttpSpaceNone.io,
        }),
      ).toBe(0);
      expect(
        JSON.parse(capHttpSpaceNone.getOut()) as {
          item: { title: string; spaceId: string | null; listId: string | null; type: string };
          source: string;
        },
      ).toMatchObject({
        source: "http",
        item: {
          title: 'Read "Dune" by Friday',
          spaceId: expect.any(String),
          listId: expect.any(String),
          type: "task",
        },
      });

      // Regression (Wave 9.5 Must-Fix ii): explicit HTTP target with bad token MUST exit 1 and NEVER write SQLite!
      const isolatedDb = join(dir, "must-not-create.sqlite");
      const capBadAuth = makeCaptureIo();
      const badAuthCode = await runAddCommand({
        rawText: "Should fail auth",
        dbPath: isolatedDb,
        explicitDbFlag: false,
        explicitHttpTarget: true,
        envUrl: `http://127.0.0.1:${port}`,
        envToken: "wrong-token-1234567890",
        io: capBadAuth.io,
      });
      expect(badAuthCode).toBe(1);
      expect(capBadAuth.getErr()).toContain("Authentication failed");
      expect(existsSync(isolatedDb)).toBe(false);

      // Direct SQLite `add` resolves #space + #label tokens cleanly via parseQuickCapture!
      const lbl = core.createLabel({ spaceId: null, name: "Backend", color: "#6366f1" });
      const capLbl = makeCaptureIo();
      const lblCode = await runAddCommand({
        rawText: "Tune SQLite cache #backend p2",
        dbPath,
        explicitDbFlag: true,
        io: capLbl.io,
      });
      expect(lblCode).toBe(0);
      const tagged = core.listItems({ labelId: lbl.id });
      expect(tagged.some((i) => i.title === "Tune SQLite cache" && i.priority === "high")).toBe(
        true,
      );

      // Direct SQLite `add` resolves non-ASCII, emoji, symbol, and accent-insensitive #labels accurately (#81)
      const lblHome = core.createLabel({ spaceId: null, name: "дом", color: "#10b981" });
      const lblUrgent = core.createLabel({ spaceId: null, name: "срочно", color: "#ef4444" });
      const lblNaive = core.createLabel({ spaceId: null, name: "naïve", color: "#f59e0b" });
      const lblC = core.createLabel({ spaceId: null, name: "C", color: "#3b82f6" });
      const lblCSharp = core.createLabel({ spaceId: null, name: "C#", color: "#06b6d4" });
      const lblCpp = core.createLabel({ spaceId: null, name: "C++", color: "#8b5cf6" });
      const lblFire = core.createLabel({ spaceId: null, name: "🔥", color: "#ec4899" });

      const capRu = makeCaptureIo();
      expect(
        await runAddCommand({
          rawText: "Позвонить в банк #срочно",
          dbPath,
          explicitDbFlag: true,
          json: true,
          io: capRu.io,
        }),
      ).toBe(0);
      const ruItem = (JSON.parse(capRu.getOut()) as { item: { title: string; labelIds: string[] } })
        .item;
      expect(ruItem.title).toBe("Позвонить в банк");
      expect(ruItem.labelIds).toEqual([lblUrgent.id]);
      expect(ruItem.labelIds).not.toContain(lblHome.id);

      const capSymbols = makeCaptureIo();
      expect(
        await runAddCommand({
          rawText: "Port parser #C++ #C# #🔥 #naive",
          dbPath,
          explicitDbFlag: true,
          json: true,
          io: capSymbols.io,
        }),
      ).toBe(0);
      const symItem = (
        JSON.parse(capSymbols.getOut()) as { item: { title: string; labelIds: string[] } }
      ).item;
      expect(symItem.title).toBe("Port parser");
      expect(symItem.labelIds).toEqual([lblCpp.id, lblCSharp.id, lblFire.id, lblNaive.id]);
      expect(symItem.labelIds).not.toContain(lblC.id);

      const capUnmatched = makeCaptureIo();
      expect(
        await runAddCommand({
          rawText: "Check #紧急 #!! #— #C--",
          dbPath,
          explicitDbFlag: true,
          json: true,
          io: capUnmatched.io,
        }),
      ).toBe(0);
      const unmatchedItem = (
        JSON.parse(capUnmatched.getOut()) as { item: { title: string; labelIds: string[] } }
      ).item;
      expect(unmatchedItem.title).toBe("Check #紧急 #!! #— #C--");
      expect(unmatchedItem.labelIds).toEqual([]);

      // Direct SQLite `add` parses trailing "waiting for <person>" into waitingOn + waitingNote (#118)
      const capWait = makeCaptureIo();
      expect(
        await runAddCommand({
          rawText: "Get the key back waiting for Mr. Kim",
          dbPath,
          explicitDbFlag: true,
          io: capWait.io,
        }),
      ).toBe(0);
      expect(capWait.getOut()).toContain("waiting for Mr. Kim");
      expect(
        core
          .listItems({ waitingOn: "other" })
          .some((i) => i.title === "Get the key back" && i.waitingNote === "Mr. Kim"),
      ).toBe(true);

      // Direct SQLite `add` enforces 240-char title limit cleanly
      const capTooLong = makeCaptureIo();
      const tooLongCode = await runAddCommand({
        rawText: "x".repeat(260),
        dbPath,
        explicitDbFlag: true,
        io: capTooLong.io,
      });
      expect(tooLongCode).toBe(1);
      expect(capTooLong.getErr()).toContain("Invalid item");

      // Quick capture preserves apostrophes/hyphens, strips quotes cleanly, and reports invalid dates/times
      const capBoundary = makeCaptureIo();
      expect(
        await runAddCommand({
          rawText: "Prepare for next Monday's meeting",
          dbPath,
          explicitDbFlag: true,
          todayKeyOverride: "2026-12-22",
          json: true,
          io: capBoundary.io,
        }),
      ).toBe(0);
      const boundaryJson = JSON.parse(capBoundary.getOut()) as {
        item: { title: string; scheduledFor: string | null };
        warnings: unknown[];
      };
      expect(boundaryJson.item.title).toBe("Prepare for next Monday's meeting");
      expect(boundaryJson.item.scheduledFor).toBeNull();
      expect(boundaryJson.warnings).toEqual([]);

      const capQuoted = makeCaptureIo();
      expect(
        await runAddCommand({
          rawText: 'Ask about the "P1" incident',
          dbPath,
          explicitDbFlag: true,
          json: true,
          io: capQuoted.io,
        }),
      ).toBe(0);
      const quotedJson = JSON.parse(capQuoted.getOut()) as {
        item: { title: string; priority: string };
      };
      expect(quotedJson.item.title).toBe("Ask about the P1 incident");
      expect(quotedJson.item.priority).toBe("none");

      // Non-keyword quotation marks stay in the title, while surrounding keywords still parse (#63)
      const capKeepQuotes = makeCaptureIo();
      expect(
        await runAddCommand({
          rawText: 'Fix the "Save" button',
          dbPath,
          explicitDbFlag: true,
          json: true,
          io: capKeepQuotes.io,
        }),
      ).toBe(0);
      expect((JSON.parse(capKeepQuotes.getOut()) as { item: { title: string } }).item.title).toBe(
        'Fix the "Save" button',
      );

      const capKeepQuotesWithKeyword = makeCaptureIo();
      expect(
        await runAddCommand({
          rawText: 'Reply "yes" to Sam tomorrow',
          dbPath,
          explicitDbFlag: true,
          todayKeyOverride: "2026-12-22",
          json: true,
          io: capKeepQuotesWithKeyword.io,
        }),
      ).toBe(0);
      expect(
        (
          JSON.parse(capKeepQuotesWithKeyword.getOut()) as {
            item: { title: string; scheduledFor: string | null };
          }
        ).item,
      ).toMatchObject({
        title: 'Reply "yes" to Sam',
        scheduledFor: "2026-12-23",
      });

      // `--space none` (case-insensitive) routes to the default Inbox list and overrides `#space` (#63)
      const spaceForNoneTest = core.createSpace({ name: "Home", template: "life_area" });
      const capSpaceNone = makeCaptureIo();
      expect(
        await runAddCommand({
          rawText: "Buy milk",
          spaceFlag: "none",
          dbPath,
          explicitDbFlag: true,
          json: true,
          io: capSpaceNone.io,
        }),
      ).toBe(0);
      const personalAfterNone = core.listSpaces().find((s) => s.slug === "personal");
      const inboxListIdAfterNone = core.readInboxListId();
      expect(personalAfterNone).toBeDefined();
      expect(inboxListIdAfterNone).toBeTruthy();
      expect(
        (
          JSON.parse(capSpaceNone.getOut()) as {
            item: { title: string; spaceId: string; listId: string; type: string };
          }
        ).item,
      ).toMatchObject({
        title: "Buy milk",
        spaceId: personalAfterNone?.id,
        listId: inboxListIdAfterNone,
        type: "task",
      });

      const capSpaceNoneOverride = makeCaptureIo();
      expect(
        await runAddCommand({
          rawText: "Buy milk #home tomorrow",
          spaceFlag: "NONE",
          dbPath,
          explicitDbFlag: true,
          todayKeyOverride: "2026-12-22",
          json: true,
          io: capSpaceNoneOverride.io,
        }),
      ).toBe(0);
      const noneOverrideItem = (
        JSON.parse(capSpaceNoneOverride.getOut()) as {
          item: {
            title: string;
            spaceId: string;
            listId: string;
            scheduledFor: string | null;
          };
        }
      ).item;
      expect(noneOverrideItem).toMatchObject({
        title: "Buy milk",
        spaceId: personalAfterNone?.id,
        scheduledFor: "2026-12-23",
      });
      expect(noneOverrideItem.spaceId).not.toBe(spaceForNoneTest.space.id);
      expect(noneOverrideItem.listId).toBeTruthy();
      expect(spaceForNoneTest.space.id).toBeTruthy();

      // An actual Space named "None" takes precedence over the `--space none` alias
      const literalNoneDir = makeTempDir();
      const literalNoneDb = join(literalNoneDir, "literal-none.sqlite");
      const literalNoneCore = new B4WorkCore(literalNoneDb);
      const noneSpace = literalNoneCore.createSpace({ name: "None", template: "project" });
      literalNoneCore.close();
      const capLiteralNone = makeCaptureIo();
      expect(
        await runAddCommand({
          rawText: "Task in Space named None",
          spaceFlag: "none",
          dbPath: literalNoneDb,
          explicitDbFlag: true,
          json: true,
          io: capLiteralNone.io,
        }),
      ).toBe(0);
      expect(
        (
          JSON.parse(capLiteralNone.getOut()) as {
            item: { title: string; spaceId: string | null };
          }
        ).item,
      ).toMatchObject({
        title: "Task in Space named None",
        spaceId: noneSpace.space.id,
      });

      const capWarn = makeCaptureIo();
      expect(
        await runAddCommand({
          rawText: "Renew passport due:feb-3 ~500h",
          dbPath,
          explicitDbFlag: true,
          io: capWarn.io,
        }),
      ).toBe(0);
      expect(capWarn.getOut()).toContain('"Renew passport due:feb-3 ~500h"');
      expect(capWarn.getErr()).toContain("due:feb-3");
      expect(capWarn.getErr()).toContain("~500h");

      const capWarnJson = makeCaptureIo();
      expect(
        await runAddCommand({
          rawText: "Renew passport due:2027-02-30",
          dbPath,
          explicitDbFlag: true,
          json: true,
          io: capWarnJson.io,
        }),
      ).toBe(0);
      const warnJson = JSON.parse(capWarnJson.getOut()) as {
        item: { title: string; dueAt: string | null };
        warnings: Array<{ token: string; reason: string }>;
      };
      expect(warnJson.item.title).toBe("Renew passport due:2027-02-30");
      expect(warnJson.item.dueAt).toBeNull();
      expect(warnJson.warnings).toEqual([
        { token: "due:2027-02-30", reason: expect.stringMatching(/valid calendar date/i) },
      ]);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      core.close();
    }

    // Regression (Wave 9.5 Must-Fix ii): explicit HTTP target on a DEAD port MUST exit 1 and NEVER create local SQLite!
    const deadDb = join(dir, "dead-port-must-not-create.sqlite");
    const capDead = makeCaptureIo();
    const deadCode = await runAddCommand({
      rawText: "Should not hit sqlite",
      dbPath: deadDb,
      explicitDbFlag: false,
      explicitHttpTarget: true,
      host: "127.0.0.1",
      port: String(port),
      envToken: token,
      io: capDead.io,
    });
    expect(deadCode).toBe(1);
    expect(capDead.getErr()).toContain("Could not connect");
    expect(existsSync(deadDb)).toBe(false);
  });

  it("`doctor` verifies healthy DB, warns on loose tokens/missing backups, fails on missing/corrupt/FTS5-drifted DB without mutating files", () => {
    const dir = makeTempDir();

    // 1. Missing DB -> fail (exit 1) and MUST NOT create the missing file!
    const missingDb = join(dir, "never-existed.sqlite");
    const capMissing = makeCaptureIo();
    expect(runDoctorCommand({ dbPath: missingDb, io: capMissing.io })).toBe(1);
    expect(existsSync(missingDb)).toBe(false);

    // 2. Healthy DB + 0600 tokens + fresh backup -> all OK, exit 0!
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    core.createItem({ title: "Indexed doctor task" });
    createSqliteBackup(core);
    core.close();

    const daemonTokPath = join(dir, "daemon.token");
    const agentTokPath = join(dir, "agent.token");
    writeFileSync(daemonTokPath, "a-strong-daemon-token-value-123456\n", { mode: 0o600 });
    writeFileSync(agentTokPath, "a-strong-agent-token-value-1234567\n", { mode: 0o600 });
    chmodSync(daemonTokPath, 0o600);
    chmodSync(agentTokPath, 0o600);

    const healthy = inspectWorkspaceHealth(dbPath);
    expect(healthy.ok).toBe(true);
    expect(healthy.checks.every((c) => c.status === "ok")).toBe(true);
    expect(runDoctorCommand({ dbPath, json: true, io: makeCaptureIo().io })).toBe(0);

    // 3. Loose 0644 token permissions + stale backup (> 48h) -> warn (still exit 0)
    chmodSync(daemonTokPath, 0o644);
    const threeDaysLater = new Date(Date.now() + 72 * 3_600_000);
    const warned = inspectWorkspaceHealth(dbPath, threeDaysLater);
    expect(warned.ok).toBe(true);
    expect(warned.checks.find((c) => c.id === "token_daemon")?.status).toBe(
      process.platform === "win32" ? "ok" : "warn",
    );
    expect(warned.checks.find((c) => c.id === "backup_age")?.status).toBe("warn");

    // 4. Real FTS5 content-table drift -> fts5_items_fts FAIL (exit 1)!
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec("DROP TRIGGER items_au;");
    rawDb.exec("UPDATE items SET title = 'Drifted Title Not In FTS';");
    rawDb.close();
    const drifted = inspectWorkspaceHealth(dbPath);
    expect(drifted.ok).toBe(false);
    expect(drifted.checks.find((c) => c.id === "fts5_items_fts")?.status).toBe("fail");
    expect(runDoctorCommand({ dbPath, io: makeCaptureIo().io })).toBe(1);

    // 5. Corrupt non-SQLite file -> sqlite_integrity FAIL (exit 1)!
    const corruptDb = join(dir, "corrupt.sqlite");
    writeFileSync(corruptDb, "not a sqlite database at all", "utf8");
    const corruptReport = inspectWorkspaceHealth(corruptDb);
    expect(corruptReport.ok).toBe(false);
    expect(corruptReport.checks.find((c) => c.id === "sqlite_integrity")?.status).toBe("fail");

    // 6. Regression (Wave 9.5): `doctor` with an uncheckpointed -wal file MUST NOT checkpoint or mutate any byte on disk!
    const walDbPath = join(dir, "wal-live.sqlite");
    const walCore = new B4WorkCore(walDbPath);
    walCore.createItem({ title: "Committed to WAL" });
    // Keep walCore open while inspecting so -wal exists with live frames!
    const hashFile = (p: string) =>
      existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : null;
    try {
      const beforeDbHash = hashFile(walDbPath);
      const beforeWalHash = hashFile(`${walDbPath}-wal`);
      const walReport = inspectWorkspaceHealth(walDbPath);
      expect(walReport.ok).toBe(true);
      expect(hashFile(walDbPath)).toBe(beforeDbHash);
      expect(hashFile(`${walDbPath}-wal`)).toBe(beforeWalHash);
    } finally {
      walCore.close();
    }
  });

  it("`b4work doctor` reports healthy, warning (<24h), and failing (>=24h) off-site backup copies", async () => {
    const dir = makeTempDir();
    const dbDir = join(dir, "data");
    const copiesDir = join(dir, "copies");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(copiesDir, { recursive: true });
    const dbPath = join(dbDir, "state.sqlite");

    const now = new Date("2026-12-20T09:00:00.000Z");
    const core = new B4WorkCore(dbPath, { clock: () => now });
    try {
      createSqliteBackup(core);
      core.setBackupOffsiteConfig({ dir: copiesDir, autoCopy: true });
      const { syncBackupsToOffsiteDir } = await import("@b4work/core");
      await syncBackupsToOffsiteDir(core);
    } finally {
      core.close();
    }

    // 1. Healthy off-site copies -> ok (exit 0)
    const okReport = inspectWorkspaceHealth(dbPath, new Date("2026-12-20T10:00:00.000Z"));
    expect(okReport.ok).toBe(true);
    expect(okReport.checks.find((c) => c.id === "backup_offsite")?.status).toBe("ok");

    // 2. Folder disappears 2 hours later -> warn (< 24h)
    rmSync(copiesDir, { recursive: true, force: true });
    const warnReport = inspectWorkspaceHealth(dbPath, new Date("2026-12-20T11:00:00.000Z"));
    expect(warnReport.ok).toBe(true);
    const warnCheck = warnReport.checks.find((c) => c.id === "backup_offsite");
    expect(warnCheck?.status).toBe("warn");
    expect(warnCheck?.detail).toMatch(/gone/i);

    // 3. Still missing after > 24h -> fail (Overall: ISSUES FOUND, exit 1)
    const failTime = new Date("2026-12-21T12:00:00.000Z");
    const failReport = inspectWorkspaceHealth(dbPath, failTime);
    expect(failReport.ok).toBe(false);
    const failCheck = failReport.checks.find((c) => c.id === "backup_offsite");
    expect(failCheck?.status).toBe("fail");
    expect(failCheck?.detail).toMatch(/gone/i);

    const out = makeCaptureIo();
    expect(runDoctorCommand({ dbPath, now: failTime, io: out.io })).toBe(1);
    expect(out.getOut()).toContain("[FAIL] Backup copies:");
    expect(out.getOut()).toContain("Overall: Problems found");

    // 4. With automatic copying turned off and no recorded error, an unplugged drive warns instead of failing
    const pausedCore = new B4WorkCore(dbPath, { clock: () => now });
    try {
      pausedCore.setBackupOffsiteConfig({ autoCopy: false });
    } finally {
      pausedCore.close();
    }
    const pausedReport = inspectWorkspaceHealth(dbPath, failTime);
    expect(pausedReport.ok).toBe(true);
    const pausedCheck = pausedReport.checks.find((c) => c.id === "backup_offsite");
    expect(pausedCheck?.status).toBe("warn");
    expect(pausedCheck?.detail).toContain("automatic copying is off");
  });

  it("`b4work backup restore` refuses while a daemon is alive (PID file OR HTTP 401 probe, even with --db) unless --force", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    core.createItem({ title: "Before backup" });
    const snap = createSqliteBackup(core);
    core.close();

    const here = dirname(fileURLToPath(import.meta.url));
    const cliPath = resolve(here, "../cli.ts");

    // 1. Live PID file beside `--db` MUST refuse restore without --force (even when HTTP port is dead!)
    const pidFile = `${dbPath}.pid`;
    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: 59999 }), {
      mode: 0o600,
    });
    let pidBlocked = false;
    try {
      await execFileAsync(
        process.execPath,
        [cliPath, "backup", "restore", snap.filename, "--db", dbPath],
        {
          env: { ...process.env, B4WORK_PORT: "59999", B4WORK_URL: "" },
        },
      );
    } catch (err) {
      pidBlocked = true;
      const stderr = String((err as { stderr?: string }).stderr ?? "");
      expect(stderr).toContain("is running against");
    }
    expect(pidBlocked).toBe(true);
    rmSync(pidFile, { force: true });

    // 2. Live HTTP server returning 401 (mismatched token!) on explicit/env port MUST STILL refuse restore with --db!
    const liveCore = new B4WorkCore(dbPath);
    const app = createApp(liveCore, { authToken: "different-secret-token-1234567890" });
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((res) => server.once("listening", res));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      let http401Blocked = false;
      try {
        await execFileAsync(
          process.execPath,
          [cliPath, "backup", "restore", snap.filename, "--db", dbPath, "--port", String(port)],
          {
            env: { ...process.env, B4WORK_URL: "", B4WORK_TOKEN: "wrong-token-0000000000" },
          },
        );
      } catch (err) {
        http401Blocked = true;
        const stderr = String((err as { stderr?: string }).stderr ?? "");
        expect(stderr).toContain("HTTP 401");
      }
      expect(http401Blocked).toBe(true);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
      liveCore.close();
    }

    // 3. Once daemon is offline, restore succeeds cleanly with exit 0!
    const { stdout: okOut } = await execFileAsync(
      process.execPath,
      [cliPath, "backup", "restore", snap.filename, "--db", dbPath, "--port", String(port)],
      {
        env: { ...process.env, B4WORK_URL: "" },
      },
    );
    expect(okOut).toContain("Restored");

    // 4. Wave 12D CLI `b4work import <file> --dry-run` + real commit
    const csvFile = join(dir, "tasks.csv");
    writeFileSync(csvFile, "Title,Priority,Labels\nCLI Imported Task,high,ops\n", "utf8");
    const { stdout: dryOut } = await execFileAsync(
      process.execPath,
      [cliPath, "import", csvFile, "--dry-run", "--db", dbPath],
      { env: { ...process.env, B4WORK_URL: "" } },
    );
    expect(dryOut).toContain("Dry run (generic_csv)");
    const { stdout: impOut } = await execFileAsync(
      process.execPath,
      [cliPath, "import", csvFile, "--db", dbPath],
      { env: { ...process.env, B4WORK_URL: "" } },
    );
    expect(impOut).toContain("Imported (generic_csv");
    const verifyCore = new B4WorkCore(dbPath);
    try {
      expect(verifyCore.listItems().some((i) => i.title === "CLI Imported Task")).toBe(true);
    } finally {
      verifyCore.close();
    }

    // 5. Wave 14C/14.5 CLI `b4work mirror export <dir> --dry-run --json` creates ZERO files, leaves DB bytes untouched (SF-1), and refuses missing --db / B4WORK_DB_PATH
    const dryVaultDir = join(makeTempDir(), "cli-dry-vault");
    const dbHashBefore = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
    const { stdout: mirrorDryOut } = await execFileAsync(
      process.execPath,
      [cliPath, "mirror", "export", dryVaultDir, "--dry-run", "--json", "--db", dbPath],
      { env: { ...process.env, B4WORK_URL: "" } },
    );
    const mirrorDryJson = JSON.parse(mirrorDryOut) as { dryRun?: boolean; itemsWritten: number };
    expect(mirrorDryJson.dryRun).toBe(true);
    expect(mirrorDryJson.itemsWritten).toBeGreaterThanOrEqual(1);
    expect(existsSync(dryVaultDir)).toBe(false);
    expect(createHash("sha256").update(readFileSync(dbPath)).digest("hex")).toBe(dbHashBefore);

    const missingDbPath = join(dir, "typo-missing.sqlite");
    let missingDbErr: { code?: number; stderr?: string } | null = null;
    try {
      await execFileAsync(
        process.execPath,
        [cliPath, "mirror", "export", dryVaultDir, "--dry-run", "--db", missingDbPath],
        { env: { ...process.env, B4WORK_URL: "" } },
      );
    } catch (err) {
      missingDbErr = err as { code?: number; stderr?: string };
    }
    expect(missingDbErr).not.toBeNull();
    expect(Number(missingDbErr?.code)).toBe(1);
    expect(missingDbErr?.stderr).toContain(`Database file not found: ${missingDbPath}`);
    expect(existsSync(missingDbPath)).toBe(false);

    let missingEnvDbErr: { code?: number; stderr?: string } | null = null;
    try {
      await execFileAsync(
        process.execPath,
        [cliPath, "mirror", "export", dryVaultDir, "--dry-run"],
        { env: { ...process.env, B4WORK_URL: "", B4WORK_DB_PATH: missingDbPath } },
      );
    } catch (err) {
      missingEnvDbErr = err as { code?: number; stderr?: string };
    }
    expect(missingEnvDbErr).not.toBeNull();
    expect(Number(missingEnvDbErr?.code)).toBe(1);
    expect(missingEnvDbErr?.stderr).toContain(`Database file not found: ${missingDbPath}`);
    expect(existsSync(missingDbPath)).toBe(false);

    // 6. Wave 14.5b (SF-1 regression): failed `b4work import --space nope --dry-run` cleans up its temp DB copy!
    const csvPath = join(dir, "sample.csv");
    writeFileSync(csvPath, "Title,Status\nSample,Todo\n", "utf8");
    const dryRunTmp = mkdtempSync(join(tmpdir(), "b4work-cli-tmpcheck-"));
    try {
      let badSpaceErr: { code?: number; stderr?: string } | null = null;
      try {
        await execFileAsync(
          process.execPath,
          [cliPath, "import", csvPath, "--space", "nonexistent-space", "--dry-run", "--db", dbPath],
          {
            env: {
              ...process.env,
              B4WORK_URL: "",
              TMPDIR: dryRunTmp,
              TEMP: dryRunTmp,
              TMP: dryRunTmp,
            },
          },
        );
      } catch (err) {
        badSpaceErr = err as { code?: number; stderr?: string };
      }
      expect(badSpaceErr).not.toBeNull();
      expect(Number(badSpaceErr?.code)).toBe(1);
      expect(badSpaceErr?.stderr).toContain('There is no Space called "nonexistent-space"');
      expect(readdirSync(dryRunTmp)).toEqual([]);
    } finally {
      rmSync(dryRunTmp, { recursive: true, force: true });
    }
  });

  it("Wave 15C (v0.8c): CLI `today` short IDs + `search`, `inbox`, `done`, `focus` (SQLite & live HTTP/SSE + fail-closed ambiguity & module gating)", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "w15c.sqlite");
    const core = new B4WorkCore(dbPath);
    const sp = core.createSpace({ name: "CliWork", template: "project" });
    const todayKey = core.todayDateKey();
    const tItem = core.createItem({
      spaceId: sp.space.id,
      title: "Ship CLI Power Pack",
      scheduledFor: todayKey,
    });
    core.createItemComment({
      itemId: tItem.id,
      body: "Mentioning chrysalis inside thread comment",
      kind: "note",
    });
    const intakeItem = core.createItem({
      spaceId: null,
      type: "intake",
      title: "Untriaged Idea",
    });
    const laterItem = core.createItem({
      spaceId: null,
      type: "task",
      title: "Parked Later Task",
      waitingOn: "date",
      scheduledFor: null,
    });
    // Insert two items sharing an identical 8-char hex prefix to verify fail-closed disambiguation!
    const ambigA = core.createItem({ spaceId: sp.space.id, title: "Ambiguous First" });
    const ambigB = core.createItem({ spaceId: sp.space.id, title: "Ambiguous Second" });
    const sharedPrefix = "deadbeef";
    core.conn.db
      .prepare("UPDATE items SET id = ? WHERE id = ?")
      .run(`${sharedPrefix}-0000-4000-8000-000000000001`, ambigA.id);
    core.conn.db
      .prepare("UPDATE items SET id = ? WHERE id = ?")
      .run(`${sharedPrefix}-0000-4000-8000-000000000002`, ambigB.id);
    core.close();

    // 1. `today` prints subtle [a1b2c3] 6-char short IDs and item links under Needs me
    const linkedCore = new B4WorkCore(dbPath);
    linkedCore.createItem({
      title: "Review release PR",
      waitingOn: "me",
      waitingNote: "Ready to check: Release notes added",
      agentRef: "https://github.com/acme/shop/pull/14",
      meta: {
        links: [
          {
            id: "lnk-dup",
            url: "https://github.com/acme/shop/pull/14",
            title: "Pull request 14",
            kind: "pr",
          },
          {
            id: "lnk-doc",
            url: "https://example.com/release-checklist",
            title: "Release checklist",
            kind: "doc",
          },
          {
            id: "lnk-raw",
            url: "https://example.com/preview",
            kind: "url",
          },
        ],
      },
    });
    linkedCore.close();

    const todayBuf = makeIo();
    expect(
      await runTodayCommand({
        dbPath,
        explicitDbFlag: true,
        dateKey: todayKey,
        io: todayBuf.io,
      }),
    ).toBe(0);
    expect(todayBuf.stdout()).toContain(`[${tItem.id.slice(0, 6)}]`);
    expect(todayBuf.stdout()).toContain(
      "↗ Release checklist: https://example.com/release-checklist",
    );
    expect(todayBuf.stdout()).toContain("↗ https://example.com/preview");
    // Does not duplicate agentRef URL
    expect(todayBuf.stdout().match(/github\.com\/acme\/shop\/pull\/14/g)).toHaveLength(1);

    // 2. `search` says that the words are in a comment, with the short ID of its item
    const searchBuf = makeIo();
    expect(
      await runSearchCommand({
        dbPath,
        explicitDbFlag: true,
        query: "chrysalis",
        io: searchBuf.io,
      }),
    ).toBe(0);
    expect(searchBuf.stdout()).toContain(`[${tItem.id.slice(0, 6)}]`);
    expect(searchBuf.stdout()).toMatch(/^ +In a comment: .*chrysalis/im);

    // 3. `inbox` and `inbox --later`
    const inboxBuf = makeIo();
    expect(await runInboxCommand({ dbPath, explicitDbFlag: true, io: inboxBuf.io })).toBe(0);
    expect(inboxBuf.stdout()).toContain(`[${intakeItem.id.slice(0, 6)}]`);
    expect(inboxBuf.stdout()).not.toContain("Parked Later Task");

    const laterBuf = makeIo();
    expect(
      await runInboxCommand({ dbPath, explicitDbFlag: true, later: true, io: laterBuf.io }),
    ).toBe(0);
    expect(laterBuf.stdout()).toContain(`[${laterItem.id.slice(0, 6)}]`);

    // 4. `done` completes by 6-char prefix, is idempotent, reopens with `--reopen`, and FAILS CLOSED on ambiguous prefix!
    const ambigBuf = makeIo();
    expect(
      await runDoneCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: sharedPrefix,
        io: ambigBuf.io,
      }),
    ).toBe(1);
    expect(ambigBuf.stderr()).toContain('2 items start with "deadbeef"');
    expect(ambigBuf.stderr()).toContain("Ambiguous First");
    expect(ambigBuf.stderr()).toContain("Ambiguous Second");

    const doneBuf = makeIo();
    expect(
      await runDoneCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: tItem.id.slice(0, 6),
        json: true,
        io: doneBuf.io,
      }),
    ).toBe(0);
    const doneJson = JSON.parse(doneBuf.stdout()) as {
      changed: boolean;
      item: { completedAt: string | null };
    };
    expect(doneJson.changed).toBe(true);
    expect(doneJson.item.completedAt).toBeTruthy();

    // Idempotent second `done` returns changed: false
    const doneAgainBuf = makeIo();
    expect(
      await runDoneCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: tItem.id.slice(0, 6),
        json: true,
        io: doneAgainBuf.io,
      }),
    ).toBe(0);
    expect((JSON.parse(doneAgainBuf.stdout()) as { changed: boolean }).changed).toBe(false);

    // Reopen
    const reopenBuf = makeIo();
    expect(
      await runDoneCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: tItem.id.slice(0, 6),
        reopen: true,
        json: true,
        io: reopenBuf.io,
      }),
    ).toBe(0);
    expect(
      (JSON.parse(reopenBuf.stdout()) as { item: { completedAt: string | null } }).item.completedAt,
    ).toBeNull();

    // 5. `focus` start -> status -> complete -> cancel (when none -> exit 1) over LIVE HTTP DAEMON + SSE events!
    const liveCore = new B4WorkCore(dbPath);
    const seenEvents: string[] = [];
    const unsub = liveCore.onEvent((ev) => {
      seenEvents.push(`${ev.entityType}:${ev.action}`);
    });
    const TOKEN = "w15c-test-token";
    const app = createApp(liveCore, { authToken: TOKEN });
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolveReady) => server.once("listening", resolveReady));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const startBuf = makeIo();
      expect(
        await runFocusCommand({
          dbPath,
          subcommand: "start",
          minutes: 30,
          itemIdOrPrefix: tItem.id.slice(0, 6),
          explicitHttpTarget: true,
          envUrl: baseUrl,
          envToken: TOKEN,
          json: true,
          io: startBuf.io,
        }),
      ).toBe(0);
      const startJson = JSON.parse(startBuf.stdout()) as {
        source: string;
        session: { plannedMinutes: number; itemId: string };
      };
      expect(startJson.source).toBe("http");
      expect(startJson.session.plannedMinutes).toBe(30);
      expect(startJson.session.itemId).toBe(tItem.id);

      const statusBuf = makeIo();
      expect(
        await runFocusCommand({
          dbPath,
          subcommand: "status",
          explicitHttpTarget: true,
          envUrl: baseUrl,
          envToken: TOKEN,
          io: statusBuf.io,
        }),
      ).toBe(0);
      expect(statusBuf.stdout()).toContain("Focus timer running:");

      const completeBuf = makeIo();
      expect(
        await runFocusCommand({
          dbPath,
          subcommand: "complete",
          explicitHttpTarget: true,
          envUrl: baseUrl,
          envToken: TOKEN,
          io: completeBuf.io,
        }),
      ).toBe(0);
      expect(completeBuf.stdout()).toContain("Finished focus timer");
      expect(seenEvents).toContain("focus_session:focus.started");
      expect(seenEvents).toContain("focus_session:focus.completed");

      // Cancel when idle fails closed (exit 1)
      const idleCancelBuf = makeIo();
      expect(
        await runFocusCommand({
          dbPath,
          subcommand: "cancel",
          explicitHttpTarget: true,
          envUrl: baseUrl,
          envToken: TOKEN,
          io: idleCancelBuf.io,
        }),
      ).toBe(1);

      // Module gating in BOTH HTTP and SQLite modes!
      liveCore.setModuleConfig("intake", { globalMode: "disabled" });
      liveCore.setModuleConfig("today", { globalMode: "disabled" });
      const disInboxHttp = makeIo();
      expect(
        await runInboxCommand({
          dbPath,
          explicitHttpTarget: true,
          envUrl: baseUrl,
          envToken: TOKEN,
          io: disInboxHttp.io,
        }),
      ).toBe(1);
      expect(disInboxHttp.stderr()).toContain("Intake is off.");

      const disFocusHttp = makeIo();
      expect(
        await runFocusCommand({
          dbPath,
          subcommand: "status",
          explicitHttpTarget: true,
          envUrl: baseUrl,
          envToken: TOKEN,
          io: disFocusHttp.io,
        }),
      ).toBe(1);
      expect(disFocusHttp.stderr()).toContain("Today is off.");

      // Explicit HTTP target to dead port fails closed (NEVER silently falls back to SQLite!)
      const deadTargetBuf = makeIo();
      expect(
        await runSearchCommand({
          dbPath,
          query: "chrysalis",
          explicitHttpTarget: true,
          envUrl: "http://127.0.0.1:1",
          envToken: TOKEN,
          io: deadTargetBuf.io,
        }),
      ).toBe(1);
    } finally {
      unsub();
      server.close();
      liveCore.close();
    }

    // Verify SQLite module gating too (disabled intake & today fail closed with exit 1!)
    const disInboxSql = makeIo();
    expect(await runInboxCommand({ dbPath, explicitDbFlag: true, io: disInboxSql.io })).toBe(1);
    const disFocusSql = makeIo();
    expect(
      await runFocusCommand({
        dbPath,
        explicitDbFlag: true,
        subcommand: "status",
        io: disFocusSql.io,
      }),
    ).toBe(1);
  });

  it("Wave 15.5 (Opus v0.8 fixes): older-daemon idPrefix guard, empty-flag rejection, --port overrides B4WORK_URL, HTTP focus status completedCount, --/label isolation, invalid date & canceled reopen", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    const sp = core.createSpace({ name: "CLI Ops", template: "project" });
    const onlyItem = core.createItem({ spaceId: sp.space.id, title: "UNRELATED ONLY ITEM" });
    const canceledStatus = sp.statuses.find((s) => s.group === "canceled");
    expect(canceledStatus).toBeTruthy();
    const canceledItem = core.createItem({
      spaceId: sp.space.id,
      title: "Canceled Task",
      statusId: canceledStatus?.id,
    });
    core.close();

    // MF-1: simulated pre-v0.8 daemon that ignores `idPrefix` and returns unrelated items MUST fail closed!
    const { Hono } = await import("hono");
    const oldApp = new Hono();
    oldApp.get("/api/health", (c) =>
      c.json({
        ok: true,
        service: "b4work-daemon",
        version: "0.7.0",
        enabledModules: ["today", "intake"],
      }),
    );
    oldApp.get("/api/items", (c) => c.json({ items: [onlyItem], total: 1, hasMore: false }));
    const oldServer = serve({ fetch: oldApp.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => oldServer.once("listening", r));
    const oldPort = (oldServer.address() as { port: number }).port;
    try {
      const fakePrefix = onlyItem.id.startsWith("ffff") ? "000000" : "ffffff";
      const doneOldBuf = makeIo();
      const rc = await runDoneCommand({
        dbPath,
        idOrPrefix: fakePrefix,
        explicitHttpTarget: true,
        host: "127.0.0.1",
        port: String(oldPort),
        envToken: "any-tok",
        io: doneOldBuf.io,
      });
      expect(rc).toBe(1);
      expect(doneOldBuf.stderr()).toMatch(/older than this CLI/i);
    } finally {
      oldServer.close();
    }

    // SF-5 + MF-3: live HTTP daemon text `focus status` prints numeric completedCount (never `undefined`),
    // AND explicit `--port` overrides `B4WORK_URL`!
    const liveCore = new B4WorkCore(dbPath);
    const TOKEN = "w155-live-token";
    const app = createApp(liveCore, { authToken: TOKEN });
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => server.once("listening", r));
    const livePort = (server.address() as { port: number }).port;
    try {
      const textStatusBuf = makeIo();
      expect(
        await runFocusCommand({
          dbPath,
          subcommand: "status",
          explicitHttpTarget: true,
          preferHostPortOverEnvUrl: true,
          host: "127.0.0.1",
          port: String(livePort),
          envUrl: "http://127.0.0.1:1", // unreachable B4WORK_URL MUST be overridden by explicit --port!
          envToken: TOKEN,
          json: false,
          io: textStatusBuf.io,
        }),
      ).toBe(0);
      expect(textStatusBuf.stdout()).toContain("0 focus sessions");
      expect(textStatusBuf.stdout()).not.toContain("undefined");

      const jsonStatusBuf = makeIo();
      expect(
        await runFocusCommand({
          dbPath,
          subcommand: "status",
          explicitHttpTarget: true,
          host: "127.0.0.1",
          port: String(livePort),
          envToken: TOKEN,
          json: true,
          io: jsonStatusBuf.io,
        }),
      ).toBe(0);
      expect(
        (JSON.parse(jsonStatusBuf.stdout()) as { completedCount: number }).completedCount,
      ).toBe(0);
    } finally {
      server.close();
      liveCore.close();
    }

    // Nits: invalid calendar date (2026-13-45) rejected; mistyped --db does NOT create missing dir/file;
    // `done <canceled> --reopen` reopens canceled status!
    const badDateBuf = makeIo();
    expect(
      await runFocusCommand({
        dbPath,
        explicitDbFlag: true,
        subcommand: "status",
        dateKey: "2026-13-45",
        io: badDateBuf.io,
      }),
    ).toBe(1);

    const missingDb = join(dir, "never-created-dir", "typo.sqlite");
    const missingBuf = makeIo();
    expect(
      await runDoneCommand({
        dbPath: missingDb,
        explicitDbFlag: true,
        idOrPrefix: onlyItem.id.slice(0, 8),
        io: missingBuf.io,
      }),
    ).toBe(1);
    expect(existsSync(dirname(missingDb))).toBe(false);

    const reopenCanceledBuf = makeIo();
    expect(
      await runDoneCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: canceledItem.id.slice(0, 8),
        reopen: true,
        json: true,
        io: reopenCanceledBuf.io,
      }),
    ).toBe(0);
    const reopenedJson = JSON.parse(reopenCanceledBuf.stdout()) as {
      changed: boolean;
      item: { statusId: string | null };
    };
    expect(reopenedJson.changed).toBe(true);
    expect(reopenedJson.item.statusId).not.toBe(canceledStatus?.id);

    // MF-2 + SF-6: real CLI subprocess rejects `--db ""`, `--db=`, `--port ""`, and ignores `--db=...` after `--` or inside `--label`!
    const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../cli.ts");
    const fakeHome = join(dir, "fake-home");
    const runCliSub = async (cliArgs: string[], extraEnv: Record<string, string> = {}) => {
      try {
        const res = await execFileAsync(process.execPath, [cliEntry, ...cliArgs], {
          env: {
            ...process.env,
            HOME: fakeHome,
            B4WORK_URL: "",
            B4WORK_DB_PATH: "",
            ...extraEnv,
          },
        });
        return { code: 0, stdout: res.stdout, stderr: res.stderr };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
    };

    const emptyDbRes = await runCliSub(["focus", "cancel", "--db", ""]);
    expect(emptyDbRes.code).not.toBe(0);
    expect(emptyDbRes.stderr).toMatch(/non-empty/i);
    expect(existsSync(join(fakeHome, ".b4work", "state.sqlite"))).toBe(false);

    const emptyDbEqRes = await runCliSub(["today", "--db="]);
    expect(emptyDbEqRes.code).not.toBe(0);

    const emptyPortRes = await runCliSub(["search", "hi", "--port="]);
    expect(emptyPortRes.code).not.toBe(0);

    const strayDbAfterDash = join(dir, "stray-after-dash.sqlite");
    const afterDashRes = await runCliSub([
      "search",
      "--db",
      dbPath,
      "--",
      `--db=${strayDbAfterDash}`,
    ]);
    expect(afterDashRes.code).toBe(0);
    expect(existsSync(strayDbAfterDash)).toBe(false);

    const strayDbInLabel = join(dir, "stray-in-label.sqlite");
    const labelRes = await runCliSub([
      "focus",
      "start",
      "--db",
      dbPath,
      `--label=--db=${strayDbInLabel}`,
    ]);
    expect(labelRes.code).toBe(0);
    expect(existsSync(strayDbInLabel)).toBe(false);

    // Space-separated `--label --db=stray` is rejected cleanly by MF-1 flag-as-value guard
    const labelSpaceGuard = await runCliSub([
      "focus",
      "start",
      "--db",
      dbPath,
      "--label",
      `--db=${strayDbInLabel}`,
    ]);
    expect(labelSpaceGuard.code).not.toBe(0);
    expect(existsSync(strayDbInLabel)).toBe(false);

    // SF-7: `b4work backup --db <typo>` and `b4work backup list --db <typo>` fail cleanly without creating dirs/DB!
    const missingBackupDir = join(dir, "typo-backup-parent");
    const missingBackupDb = join(missingBackupDir, "missing.sqlite");
    const bkCreateRes = await runCliSub(["backup", "--db", missingBackupDb]);
    expect(bkCreateRes.code).not.toBe(0);
    expect(bkCreateRes.stderr).toMatch(/Database not found/i);
    expect(existsSync(missingBackupDir)).toBe(false);

    const bkListRes = await runCliSub(["backup", "list", "--db", missingBackupDb]);
    expect(bkListRes.code).not.toBe(0);
    expect(bkListRes.stderr).toMatch(/Database not found/i);
    expect(existsSync(missingBackupDir)).toBe(false);

    // Wave 17C/18D/19C CLI ergonomics: --version/-v, status --json, and strict flag rejection on export/doctor/mirror!
    const verRes = await runCliSub(["--version"]);
    expect(verRes.code).toBe(0);
    expect(verRes.stdout.trim()).toBe(`b4work ${B4WORK_VERSION}`);

    const shortVerRes = await runCliSub(["-v"]);
    expect(shortVerRes.code).toBe(0);
    expect(shortVerRes.stdout.trim()).toBe(`b4work ${B4WORK_VERSION}`);

    const offlineStatusJson = await runCliSub(["status", "--json", "--db", dbPath, "--port", "1"]);
    expect(offlineStatusJson.code).not.toBe(0);
    const parsedOffline = JSON.parse(offlineStatusJson.stdout) as { online: boolean };
    expect(parsedOffline.online).toBe(false);

    const badExportFlag = await runCliSub(["export", "--db", dbPath, "--fromat", "json"]);
    expect(badExportFlag.code).not.toBe(0);
    expect(badExportFlag.stderr).toMatch(/Unknown flag/i);

    const badDoctorFlag = await runCliSub(["doctor", "--db", dbPath, "--bogus"]);
    expect(badDoctorFlag.code).not.toBe(0);
    expect(badDoctorFlag.stderr).toMatch(/Unknown flag/i);

    const badMirrorForce = await runCliSub([
      "mirror",
      "export",
      join(dir, "unused-vault"),
      "--force",
      "--db",
      dbPath,
    ]);
    expect(badMirrorForce.code).not.toBe(0);
    expect(badMirrorForce.stderr).toMatch(/mirror import/i);

    // Wave 17.5 Opus v1.0.0 CLI regressions: MF-1, SF-3, SF-4, SF-7 & Nits!
    const impCsv = join(dir, "mf1.csv");
    writeFileSync(impCsv, "Title\nShould Not Import\n", "utf8");
    const mf1Import = await runCliSub([
      "import",
      impCsv,
      "--db",
      dbPath,
      "--create-space",
      "--dry-run",
    ]);
    expect(mf1Import.code).not.toBe(0);
    expect(mf1Import.stderr).toMatch(/requires a value/i);
    const checkAfterMf1 = new B4WorkCore(dbPath);
    try {
      expect(checkAfterMf1.listSpaces().some((s) => s.name === "--dry-run")).toBe(false);
      expect(checkAfterMf1.listItems().some((i) => i.title === "Should Not Import")).toBe(false);
    } finally {
      checkAfterMf1.close();
    }

    const mf1Export = await runCliSub(["export", "--db", dbPath, "--out", "--format"]);
    expect(mf1Export.code).not.toBe(0);

    // Opus v1.0.0 Re-Check MF-A: ANY space-separated `-...` value (bool=val, mistyped flags!) rejected!
    for (const badImportArgs of [
      ["import", impCsv, "--db", dbPath, "--create-space", "--dry-run=true"],
      ["import", impCsv, "--db", dbPath, "--create-space", "--dryrun"],
    ]) {
      const r = await runCliSub(badImportArgs);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toMatch(/requires a value/i);
    }
    const badExportTypo = await runCliSub([
      "export",
      "--db",
      dbPath,
      "--out",
      "--foramt",
      "--format",
      "json",
    ]);
    expect(badExportTypo.code).not.toBe(0);
    const checkAfterMfA = new B4WorkCore(dbPath);
    try {
      expect(checkAfterMfA.listSpaces().some((s) => s.name.startsWith("--"))).toBe(false);
      expect(checkAfterMfA.listItems().some((i) => i.title === "Should Not Import")).toBe(false);
    } finally {
      checkAfterMfA.close();
    }

    // Nit: `backup list --json --db <missing>` prints valid JSON
    const bkMissingJson = await runCliSub([
      "backup",
      "list",
      "--json",
      "--db",
      join(dir, "never-created-bk-json.sqlite"),
    ]);
    expect(bkMissingJson.code).not.toBe(0);
    expect((JSON.parse(bkMissingJson.stdout) as { ok: boolean }).ok).toBe(false);

    // SF-3: duplicate --db rejected cleanly
    const dupDb = await runCliSub(["export", "--db", dbPath, "--db", dbPath]);
    expect(dupDb.code).not.toBe(0);
    expect(dupDb.stderr).toMatch(/Duplicate flag/i);

    // SF-4: backup subcommands reject extra positionals, stray --force/--port, and `-- --force`
    const bkListExtra = await runCliSub(["backup", "list", "extra", "--db", dbPath]);
    expect(bkListExtra.code).not.toBe(0);
    const bkListForce = await runCliSub(["backup", "list", "--force", "--db", dbPath]);
    expect(bkListForce.code).not.toBe(0);
    const bkRestoreDashForce = await runCliSub([
      "backup",
      "restore",
      "nonexistent.sqlite",
      "--db",
      dbPath,
      "--",
      "--force",
    ]);
    expect(bkRestoreDashForce.code).not.toBe(0);

    // SF-7: serve and mcp reject unknown flags cleanly without starting anything
    for (const badCmd of [
      ["serve", "--prot", "5"],
      ["mcp", "--bogus"],
    ]) {
      const r = await runCliSub(badCmd);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toMatch(/Unknown flag/i);
    }

    // Nits: status --json --db <missing> emits valid JSON; import/mirror --db <missing> fail cleanly without creating DB
    const missingNitDb = join(dir, "never-created-nit.sqlite");
    const statusMissingJson = await runCliSub(["status", "--json", "--db", missingNitDb]);
    expect(statusMissingJson.code).not.toBe(0);
    const parsedMissingStatus = JSON.parse(statusMissingJson.stdout) as {
      online: boolean;
      error: string;
    };
    expect(parsedMissingStatus.online).toBe(false);
    expect(parsedMissingStatus.error).toContain("Database file not found");
    expect(existsSync(missingNitDb)).toBe(false);

    const impMissingDb = await runCliSub(["import", impCsv, "--db", missingNitDb]);
    expect(impMissingDb.code).not.toBe(0);
    expect(impMissingDb.stderr).not.toContain("at main");
    expect(existsSync(missingNitDb)).toBe(false);

    const mirrorMissingDb = await runCliSub([
      "mirror",
      "import",
      join(dir, "unused-vault"),
      "--db",
      missingNitDb,
    ]);
    expect(mirrorMissingDb.code).not.toBe(0);
    expect(mirrorMissingDb.stderr).not.toContain("at main");
    expect(existsSync(missingNitDb)).toBe(false);
  });

  it("Wave 18D (v1.1.0): CLI `undo`, `log`/`note` & `proposals` (tainted fail-closed & ambiguous prefix) over SQLite + live HTTP/SSE", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "w18d.sqlite");
    const core = new B4WorkCore(dbPath);
    const sp = core.createSpace({ name: "Builder", template: "project" });
    const item = core.createItem({ spaceId: sp.space.id, title: "Before CLI Undo" });
    core.updateItem(item.id, { title: "After CLI Edit" });

    const safeProp = core.createProposal({
      kind: "command",
      commandId: "items.create",
      title: "Safe CLI Task",
      spaceId: sp.space.id,
      payload: { spaceId: sp.space.id, title: "Created via CLI Proposal" },
      tainted: false,
    });
    const taintedProp = core.createProposal({
      kind: "command",
      commandId: "items.create",
      title: "Tainted External Task",
      spaceId: sp.space.id,
      payload: { spaceId: sp.space.id, title: "Created from Tainted" },
      tainted: true,
    });
    const rejectProp = core.createProposal({
      kind: "command",
      commandId: "items.create",
      title: "Reject Me",
      spaceId: sp.space.id,
      payload: { spaceId: sp.space.id, title: "Never Created" },
      tainted: false,
    });
    // Seed two proposals with an identical 8-char prefix for ambiguity fail-closed test
    const ambigP1 = core.createProposal({
      kind: "command",
      commandId: "items.create",
      title: "Ambiguous Proposal 1",
      spaceId: sp.space.id,
      payload: { spaceId: sp.space.id, title: "A1" },
    });
    const ambigP2 = core.createProposal({
      kind: "command",
      commandId: "items.create",
      title: "Ambiguous Proposal 2",
      spaceId: sp.space.id,
      payload: { spaceId: sp.space.id, title: "A2" },
    });
    core.conn.db
      .prepare("UPDATE proposals SET id = ? WHERE id = ?")
      .run("cafe0001-0000-4000-8000-000000000001", ambigP1.id);
    core.conn.db
      .prepare("UPDATE proposals SET id = ? WHERE id = ?")
      .run("cafe0001-0000-4000-8000-000000000002", ambigP2.id);
    core.close();

    // 1. `undo` and `undo --redo` in SQLite mode
    const uBuf = makeIo();
    expect(await runUndoCommand({ dbPath, explicitDbFlag: true, io: uBuf.io })).toBe(0);
    expect(uBuf.stdout()).toContain("Undid:");
    const rBuf = makeIo();
    expect(await runUndoCommand({ dbPath, explicitDbFlag: true, redo: true, io: rBuf.io })).toBe(0);
    expect(rBuf.stdout()).toContain("Redid:");

    // 2. `log` read-only on missing date does NOT create a page, then appends non-destructively twice!
    const emptyLogBuf = makeIo();
    expect(
      await runLogCommand({
        dbPath,
        explicitDbFlag: true,
        dateKey: "2026-12-22",
        json: true,
        io: emptyLogBuf.io,
      }),
    ).toBe(0);
    expect((JSON.parse(emptyLogBuf.stdout()) as { page: unknown }).page).toBeNull();

    const log1 = makeIo();
    expect(
      await runLogCommand({
        dbPath,
        explicitDbFlag: true,
        dateKey: "2026-12-22",
        text: "- Shipped v1.1 core",
        io: log1.io,
      }),
    ).toBe(0);
    const log2 = makeIo();
    expect(
      await runLogCommand({
        dbPath,
        explicitDbFlag: true,
        dateKey: "2026-12-22",
        text: "- Added CLI log command",
        json: true,
        io: log2.io,
      }),
    ).toBe(0);
    const appendedPage = (JSON.parse(log2.stdout()) as { page: { contentMd: string } }).page;
    expect(appendedPage.contentMd).toContain("Shipped v1.1 core");
    expect(appendedPage.contentMd).toContain("Added CLI log command");

    // 3. `proposals`: ambiguous prefix fails closed; tainted fails closed without --confirm-tainted;
    //    reject & approve work cleanly!
    const ambigPropBuf = makeIo();
    expect(
      await runProposalsCommand({
        dbPath,
        explicitDbFlag: true,
        subcommand: "approve",
        idOrPrefix: "cafe0001",
        io: ambigPropBuf.io,
      }),
    ).toBe(1);
    expect(ambigPropBuf.stderr()).toContain('2 requests start with "cafe0001":');

    const taintedBlocked = makeIo();
    expect(
      await runProposalsCommand({
        dbPath,
        explicitDbFlag: true,
        subcommand: "approve",
        idOrPrefix: taintedProp.id.slice(0, 8),
        io: taintedBlocked.io,
      }),
    ).toBe(1);
    expect(taintedBlocked.stderr()).toContain("--confirm-tainted");

    const taintedOk = makeIo();
    expect(
      await runProposalsCommand({
        dbPath,
        explicitDbFlag: true,
        subcommand: "approve",
        idOrPrefix: taintedProp.id.slice(0, 8),
        confirmTainted: true,
        io: taintedOk.io,
      }),
    ).toBe(0);
    expect(taintedOk.stdout()).toContain("Approved");

    const rejBuf = makeIo();
    expect(
      await runProposalsCommand({
        dbPath,
        explicitDbFlag: true,
        subcommand: "reject",
        idOrPrefix: rejectProp.id.slice(0, 8),
        reason: "Out of scope",
        io: rejBuf.io,
      }),
    ).toBe(0);
    expect(rejBuf.stdout()).toContain("Rejected");

    // 4. Live HTTP/SSE parity for `proposals approve-safe`, `undo --batch` and `log`
    const liveCore = new B4WorkCore(dbPath);
    const seenActions: string[] = [];
    const unsub = liveCore.onEvent((ev) => seenActions.push(ev.action));
    const TOKEN = "w18d-live-token";
    const app = createApp(liveCore, { authToken: TOKEN });
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => server.once("listening", r));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const httpApproveSafe = makeIo();
      expect(
        await runProposalsCommand({
          dbPath,
          subcommand: "approve-safe",
          explicitHttpTarget: true,
          envUrl: baseUrl,
          envToken: TOKEN,
          json: true,
          io: httpApproveSafe.io,
        }),
      ).toBe(0);
      const approveSafeJson = JSON.parse(httpApproveSafe.stdout()) as {
        source: string;
        result: { executed: Array<{ id: string }>; batchId: string | null };
      };
      expect(approveSafeJson.source).toBe("http");
      expect(approveSafeJson.result.executed.map((p) => p.id)).toContain(safeProp.id);
      expect(approveSafeJson.result.batchId).toBeTruthy();

      // Undo that exact approval batch over live HTTP!
      const httpUndoBatch = makeIo();
      expect(
        await runUndoCommand({
          dbPath,
          batchId: approveSafeJson.result.batchId as string,
          explicitHttpTarget: true,
          envUrl: baseUrl,
          envToken: TOKEN,
          io: httpUndoBatch.io,
        }),
      ).toBe(0);
      expect(httpUndoBatch.stdout()).not.toContain("live daemon");
      expect(seenActions).toContain("event.undone");

      const httpLog = makeIo();
      expect(
        await runLogCommand({
          dbPath,
          dateKey: "2026-12-22",
          text: "- HTTP appended note",
          explicitHttpTarget: true,
          envUrl: baseUrl,
          envToken: TOKEN,
          io: httpLog.io,
        }),
      ).toBe(0);
      expect(httpLog.stdout()).toContain("Added to");
      expect(httpLog.stdout()).not.toContain("live daemon");
    } finally {
      unsub();
      server.close();
      liveCore.close();
    }

    // 6. Real CLI subprocess strict flag & alias checks (`note`, bad subcommand flags)
    const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../cli.ts");
    const runSub = async (cliArgs: string[]) => {
      try {
        const res = await execFileAsync(process.execPath, [cliEntry, ...cliArgs], {
          env: { ...process.env, B4WORK_URL: "", B4WORK_DB_PATH: "" },
        });
        return { code: 0, stdout: res.stdout, stderr: res.stderr };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
    };

    const noteRes = await runSub(["note", "Via alias", "--date", "2026-12-22", "--db", dbPath]);
    expect(noteRes.code).toBe(0);
    expect(noteRes.stdout).toContain("Added to");

    // "proposals" is what the command used to be called
    for (const name of ["approvals", "proposals"]) {
      const listed = await runSub([name, "--db", dbPath]);
      expect(listed.code, listed.stderr).toBe(0);
      expect(listed.stdout).toContain("Approvals waiting (");
      const badFlag = await runSub([name, "list", "--confirm-tainted", "--db", dbPath]);
      expect(badFlag.code).not.toBe(0);
    }

    const badUndoPos = await runSub(["undo", "unexpected", "--db", dbPath]);
    expect(badUndoPos.code).not.toBe(0);

    // 7. Wave 18.5 (Opus MF-4, SF-5, SF-6 & Nit): failed proposal approve exits 1 (SQLite + HTTP + JSON),
    // approve-safe processes safe proposals behind >50 tainted proposals, exact UUID lookup works past 200 window
    // while short prefixes fail closed, and HTTP `log` reports per-Space hint cleanly!
    const edgeDbPath = join(dir, "w185-edge.sqlite");
    const edgeCore = new B4WorkCore(edgeDbPath);
    const edgeSp = edgeCore.createSpace({ name: "EdgeSpace", template: "project" });
    const doomedItem = edgeCore.createItem({ spaceId: edgeSp.space.id, title: "Soon Deleted" });
    const failingProp = edgeCore.createProposal({
      kind: "command",
      commandId: "items.update",
      title: "Update deleted item",
      spaceId: edgeSp.space.id,
      payload: { id: doomedItem.id, title: "Will Fail" },
    });
    const failingPropHttp = edgeCore.createProposal({
      kind: "command",
      commandId: "items.update",
      title: "Update deleted item (HTTP)",
      spaceId: edgeSp.space.id,
      payload: { id: doomedItem.id, title: "Will Fail HTTP" },
    });
    edgeCore.deleteItem(doomedItem.id);

    // Create 1 safe proposal FIRST (oldest), then 55 tainted proposals AFTER it (so safe sits past index 50!)
    const deepSafeProp = edgeCore.createProposal({
      kind: "command",
      commandId: "items.create",
      title: "Safe behind 55 tainted",
      spaceId: edgeSp.space.id,
      payload: { title: "Created Behind Tainted", spaceId: edgeSp.space.id },
      tainted: false,
    });
    for (let i = 0; i < 55; i += 1) {
      edgeCore.createProposal({
        kind: "command",
        commandId: "items.create",
        title: `Tainted noise ${i}`,
        spaceId: edgeSp.space.id,
        payload: { title: `Noise ${i}` },
        tainted: true,
      });
    }
    edgeCore.close();

    // MF-4 (SQLite + JSON): failed approval MUST exit 1!
    const failSqlBuf = makeIo();
    expect(
      await runProposalsCommand({
        dbPath: edgeDbPath,
        explicitDbFlag: true,
        subcommand: "approve",
        idOrPrefix: failingProp.id,
        json: true,
        io: failSqlBuf.io,
      }),
    ).toBe(1);
    expect(
      (JSON.parse(failSqlBuf.stdout()) as { proposal: { status: string } }).proposal.status,
    ).toBe("failed");

    // SF-5 (SQLite): approve-safe approves safe proposal sitting behind 55 tainted proposals!
    const safeBehindBuf = makeIo();
    const safeBehindCode = await runProposalsCommand({
      dbPath: edgeDbPath,
      explicitDbFlag: true,
      subcommand: "approve-safe",
      json: true,
      io: safeBehindBuf.io,
    });
    const safeBehindJson = JSON.parse(safeBehindBuf.stdout()) as {
      result: { executed: Array<{ id: string }>; failed: Array<{ id: string; error: string }> };
    };
    expect(safeBehindCode).toBe(1); // MF-4: approve-safe returns 1 when any proposal failed!
    expect(safeBehindJson.result.executed.map((p) => p.id)).toContain(deepSafeProp.id);
    expect(safeBehindJson.result.failed.map((f) => f.id)).toContain(failingPropHttp.id);

    // SF-6 + MF-4 (HTTP) + HTTP `log` per-Space hint:
    const edgeLive = new B4WorkCore(edgeDbPath);
    const oldExactProp = edgeLive.createProposal({
      kind: "command",
      commandId: "items.create",
      title: "Oldest Exact UUID Prop",
      spaceId: edgeSp.space.id,
      payload: { title: "Exact UUID Item", spaceId: edgeSp.space.id },
    });
    const failHttp2 = edgeLive.createProposal({
      kind: "command",
      commandId: "items.update",
      title: "HTTP Fail Prop 2",
      spaceId: edgeSp.space.id,
      payload: { id: doomedItem.id, title: "Still Gone" },
    });
    // Seed 205 newer tainted proposals so oldExactProp falls outside the 200-item pending list!
    for (let i = 0; i < 205; i += 1) {
      edgeLive.createProposal({
        kind: "command",
        commandId: "items.create",
        title: `Window filler ${i}`,
        spaceId: edgeSp.space.id,
        payload: { title: `Filler ${i}` },
        tainted: true,
      });
    }
    edgeLive.setModuleConfig("pages", { globalMode: "per_space" });
    const EDGE_TOKEN = "w185-edge-token";
    const edgeApp = createApp(edgeLive, { authToken: EDGE_TOKEN });
    const edgeSrv = serve({ fetch: edgeApp.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => edgeSrv.once("listening", r));
    const edgePort = (edgeSrv.address() as { port: number }).port;
    const edgeUrl = `http://127.0.0.1:${edgePort}`;
    try {
      // Short prefix refused when 200-item pending window is saturated!
      const satPrefixBuf = makeIo();
      expect(
        await runProposalsCommand({
          dbPath: edgeDbPath,
          subcommand: "approve",
          idOrPrefix: oldExactProp.id.slice(0, 8),
          explicitHttpTarget: true,
          envUrl: edgeUrl,
          envToken: EDGE_TOKEN,
          io: satPrefixBuf.io,
        }),
      ).toBe(1);
      expect(satPrefixBuf.stderr()).toContain("Give the whole ID");

      // Exact full UUID succeeds even past the 200-item window!
      const exactUuidBuf = makeIo();
      expect(
        await runProposalsCommand({
          dbPath: edgeDbPath,
          subcommand: "approve",
          idOrPrefix: oldExactProp.id,
          explicitHttpTarget: true,
          envUrl: edgeUrl,
          envToken: EDGE_TOKEN,
          io: exactUuidBuf.io,
        }),
      ).toBe(0);
      expect(exactUuidBuf.stdout()).toContain("Approved");

      // MF-4 (HTTP): failed proposal exits 1 and prints error to stderr!
      const httpFailBuf = makeIo();
      expect(
        await runProposalsCommand({
          dbPath: edgeDbPath,
          subcommand: "approve",
          idOrPrefix: failHttp2.id,
          explicitHttpTarget: true,
          envUrl: edgeUrl,
          envToken: EDGE_TOKEN,
          io: httpFailBuf.io,
        }),
      ).toBe(1);
      expect(httpFailBuf.stderr()).toContain("failed");

      // Nit: HTTP `log` gives exact per-Space `--space <slug>` hint when pages is per_space!
      const perSpaceLogBuf = makeIo();
      expect(
        await runLogCommand({
          dbPath: edgeDbPath,
          explicitHttpTarget: true,
          envUrl: edgeUrl,
          envToken: EDGE_TOKEN,
          io: perSpaceLogBuf.io,
        }),
      ).toBe(1);
      expect(perSpaceLogBuf.stderr()).toContain(
        "Pages is only on for chosen Spaces. Pass --space <name>",
      );
    } finally {
      edgeSrv.close();
      edgeLive.close();
    }
  });

  it("Wave 19C (v1.2.0): CLI show, reply & mirror --import-new-pages over SQLite + live HTTP/SSE", async () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-cli-w19c-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "data", "state.sqlite");
    const vaultDir = join(dir, "vault");

    const seed = new B4WorkCore(dbPath);
    const sp = seed.createSpace({ name: "CLI Ops", template: "project" });
    const parent = seed.createItem({
      spaceId: sp.space.id,
      title: "Launch v1.2.0",
      description: "Final readiness checklist",
      priority: "high",
    });
    seed.askHuman({
      itemId: parent.id,
      question: "Approve release notes?",
      answers: ["Yes (Recommended)", "Not yet"],
    });
    seed.createItem({ spaceId: sp.space.id, parentId: parent.id, title: "Verify CLI tests" });
    seed.createItemComment({ itemId: parent.id, body: "Ready for review?", kind: "question" });
    seed.close();

    // 1. SQLite `show` (text + JSON) & missing-DB guard
    const missingShow = makeCaptureIo();
    expect(
      await runShowCommand({
        dbPath: join(dir, "nope.sqlite"),
        explicitDbFlag: true,
        idOrPrefix: parent.id.slice(0, 6),
        io: missingShow.io,
      }),
    ).toBe(1);
    expect(existsSync(join(dir, "nope.sqlite"))).toBe(false);

    const showSql = makeCaptureIo();
    expect(
      await runShowCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: parent.id.slice(0, 8),
        io: showSql.io,
      }),
    ).toBe(0);
    expect(showSql.getOut()).toContain("Launch v1.2.0");
    expect(showSql.getOut()).toContain("Verify CLI tests");
    expect(showSql.getOut()).toContain("Ready for review?");
    expect(showSql.getOut()).toContain('Answers:   "Yes" (recommended), "Not yet"');

    // 2. SQLite `reply` (clear Needs Me)
    const replySql = makeCaptureIo();
    expect(
      await runReplyCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: parent.id.slice(0, 8),
        body: "Approved — proceed!",
        handback: "clear",
        json: true,
        io: replySql.io,
      }),
    ).toBe(0);
    const replyParsed = JSON.parse(replySql.getOut()) as {
      item: { waitingOn: string | null };
      comment: { kind: string; body: string };
      batchId: string;
    };
    expect(replyParsed.item.waitingOn).toBeNull();
    expect(replyParsed.comment.kind).toBe("answer");
    expect(replyParsed.batchId).toBeTruthy();

    // 3. Subprocess flag guards & `mirror import --import-new-pages`
    const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../cli.ts");
    const runSub = async (cliArgs: string[]) => {
      try {
        const res = await execFileAsync(process.execPath, [cliEntry, ...cliArgs], {
          env: { ...process.env, B4WORK_URL: "", B4WORK_TOKEN: "" },
        });
        return { code: 0, stdout: res.stdout, stderr: res.stderr };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
    };

    const badCombo = await runSub([
      "reply",
      parent.id.slice(0, 8),
      "Nope",
      "--to-agent",
      "--done",
      "--db",
      dbPath,
    ]);
    expect(badCombo.code).not.toBe(0);
    expect(badCombo.stderr).toMatch(/Cannot combine/i);

    const badMirrorExportNew = await runSub([
      "mirror",
      "export",
      vaultDir,
      "--import-new-pages",
      "--db",
      dbPath,
    ]);
    expect(badMirrorExportNew.code).not.toBe(0);

    expect((await runSub(["mirror", "export", vaultDir, "--db", dbPath])).code).toBe(0);
    mkdirSync(join(vaultDir, "Pages"), { recursive: true });
    writeFileSync(
      join(vaultDir, "Pages", "cli-new-page.md"),
      "# CLI Vault Page\n\nCreated via CLI test.\n",
      "utf8",
    );
    const mirImpRes = await runSub([
      "mirror",
      "import",
      vaultDir,
      "--import-new-pages",
      "--json",
      "--db",
      dbPath,
    ]);
    expect(mirImpRes.code).toBe(0);
    expect((JSON.parse(mirImpRes.stdout) as { pagesCreated?: number }).pagesCreated).toBe(1);

    // 4. Live HTTP mode for `show`, `reply --to-agent`
    const liveCore = new B4WorkCore(dbPath);
    const TOK = "cli-w19c-http-token";
    const app = createApp(liveCore, { authToken: TOK });
    const srv = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => srv.once("listening", r));
    const port = (srv.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}`;
    try {
      const showHttp = makeCaptureIo();
      expect(
        await runShowCommand({
          dbPath,
          idOrPrefix: parent.id.slice(0, 8),
          explicitHttpTarget: true,
          envUrl: url,
          envToken: TOK,
          json: true,
          io: showHttp.io,
        }),
      ).toBe(0);
      expect((JSON.parse(showHttp.getOut()) as { source: string }).source).toBe("http");

      // Ask a fresh question so `parent` is back in Needs me before testing HTTP reply
      liveCore.askHuman({ itemId: parent.id, question: "Ready to hand back?" });
      const replyHttp = makeCaptureIo();
      expect(
        await runReplyCommand({
          dbPath,
          idOrPrefix: parent.id.slice(0, 8),
          body: "Handing back to agent",
          handback: "agent",
          explicitHttpTarget: true,
          envUrl: url,
          envToken: TOK,
          json: true,
          io: replyHttp.io,
        }),
      ).toBe(0);
      expect(
        (JSON.parse(replyHttp.getOut()) as { item: { waitingOn: string } }).item.waitingOn,
      ).toBe("agent");

      // 6. Wave 19.5 (Backend MF-5, Nit-1, Nit-2): show formats repeatRule + resolves archived items; reply rejects --note without --to-agent
      const recArchived = liveCore.createItem({
        spaceId: sp.space.id,
        title: "Archived Repeating",
        scheduledFor: "2026-12-22",
        repeatRule: { frequency: "weekly", interval: 2, from: "scheduled" },
      });
      liveCore.updateItem(recArchived.id, { archivedAt: new Date().toISOString() });

      const showRecText = makeCaptureIo();
      expect(
        await runShowCommand({
          dbPath,
          idOrPrefix: recArchived.id.slice(0, 8),
          explicitDbFlag: true,
          json: false,
          io: showRecText.io,
        }),
      ).toBe(0);
      expect(showRecText.getOut()).toContain("Archived Repeating");
      expect(showRecText.getOut()).toContain("Every 2 weeks");
      expect(showRecText.getOut()).not.toContain("[object Object]");

      const showRecHttp = makeCaptureIo();
      expect(
        await runShowCommand({
          dbPath,
          idOrPrefix: recArchived.id.slice(0, 8),
          explicitHttpTarget: true,
          envUrl: url,
          envToken: TOK,
          json: false,
          io: showRecHttp.io,
        }),
      ).toBe(0);
      expect(showRecHttp.getOut()).toContain("Every 2 weeks");
      expect(showRecHttp.getOut()).not.toContain("[object Object]");

      // NEW-SF-3: `done` and `reply` reject archived items consistently in BOTH HTTP and direct SQLite modes
      for (const explicitHttpTarget of [false, true]) {
        const doneArch = makeCaptureIo();
        expect(
          await runDoneCommand({
            dbPath,
            idOrPrefix: recArchived.id.slice(0, 8),
            explicitDbFlag: !explicitHttpTarget,
            explicitHttpTarget,
            envUrl: explicitHttpTarget ? url : undefined,
            envToken: explicitHttpTarget ? TOK : undefined,
            io: doneArch.io,
          }),
        ).toBe(1);
        expect(doneArch.getErr()).toContain("No active item starts with");
        const replyArch = makeCaptureIo();
        expect(
          await runReplyCommand({
            dbPath,
            idOrPrefix: recArchived.id.slice(0, 8),
            body: "Should fail on archived",
            handback: "clear",
            explicitDbFlag: !explicitHttpTarget,
            explicitHttpTarget,
            envUrl: explicitHttpTarget ? url : undefined,
            envToken: explicitHttpTarget ? TOK : undefined,
            io: replyArch.io,
          }),
        ).toBe(1);
        expect(replyArch.getErr()).toContain("No active item starts with");
      }

      const badNoteWithKeep = await runSub([
        "reply",
        parent.id.slice(0, 8),
        "Hello",
        "--keep",
        "--note",
        "Stray note",
        "--db",
        dbPath,
      ]);
      expect(badNoteWithKeep.code).not.toBe(0);
      expect(badNoteWithKeep.stderr).toMatch(/--note cannot be used with.*--keep/i);
    } finally {
      srv.close();
      liveCore.close();
    }
  });

  const hasSignals = process.platform !== "win32";
  it.runIf(hasSignals)("`b4work serve` stops on SIGTERM and removes the PID file", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "sigterm.sqlite");
    const freePort = await new Promise<number>((resolvePort, rejectPort) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const addr = s.address();
        const p = typeof addr === "object" && addr ? addr.port : 0;
        s.close(() => resolvePort(p));
      });
      s.on("error", rejectPort);
    });
    const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../cli.ts");
    const child = spawn(
      process.execPath,
      [cliEntry, "serve", "--db", dbPath, "--port", String(freePort)],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, B4WORK_TOKEN: "", B4WORK_AGENT_TOKEN: "" },
      },
    );
    try {
      const pidFile = `${dbPath}.pid`;
      let ready = false;
      for (let i = 0; i < 60; i += 1) {
        if (existsSync(pidFile)) {
          try {
            const r = await fetch(`http://127.0.0.1:${freePort}/api/health`);
            if (r.status === 401 || r.ok) {
              ready = true;
              break;
            }
          } catch {
            // still starting
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(ready).toBe(true);
      const daemonPid = (JSON.parse(readFileSync(pidFile, "utf8")) as { pid: number }).pid;
      child.kill("SIGTERM");
      const exited = await new Promise<{ code: number | null; timedOut: boolean }>((res) => {
        const t = setTimeout(() => res({ code: null, timedOut: true }), 4000);
        child.once("exit", (code) => {
          clearTimeout(t);
          res({ code, timedOut: false });
        });
      });
      expect(exited.timedOut).toBe(false);
      expect(exited.code).toBe(0);
      expect(existsSync(pidFile)).toBe(false);
      let stillAlive = false;
      try {
        process.kill(daemonPid, 0);
        stillAlive = true;
      } catch {
        stillAlive = false;
      }
      expect(stillAlive).toBe(false);
    } finally {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
  });

  it("`b4work mirror export` reports removed, renamed, changed, and another-B4Work file counts in dry-run and real output", async () => {
    const dir = makeTempDir();
    const db1Path = join(dir, "data1", "m1.sqlite");
    const db2Path = join(dir, "data2", "m2.sqlite");
    const vaultDir = join(dir, "shared-vault");
    const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../cli.ts");

    const core1 = new B4WorkCore(db1Path);
    const pRename = core1.createPage({ spaceId: null, title: "Before Rename", contentMd: "body" });
    const pDelete = core1.createPage({ spaceId: null, title: "To Delete", contentMd: "bye" });
    const pDirty = core1.createPage({ spaceId: null, title: "Will Change", contentMd: "v1" });
    core1.close();

    // Initial export from DB #1
    await execFileAsync(
      process.execPath,
      [cliEntry, "mirror", "export", vaultDir, "--db", db1Path],
      {
        env: { ...process.env, B4WORK_URL: "", B4WORK_TOKEN: "" },
      },
    );

    // DB #2 writes a foreign page + foreign item into the same folder
    const core2 = new B4WorkCore(db2Path);
    core2.createPage({ spaceId: null, title: "Other Mac Page", contentMd: "from mac 2" });
    core2.createItem({ spaceId: null, title: "Other Mac Item", description: "from mac 2" });
    core2.close();
    const expOther = await execFileAsync(
      process.execPath,
      [cliEntry, "mirror", "export", vaultDir, "--db", db2Path],
      { env: { ...process.env, B4WORK_URL: "", B4WORK_TOKEN: "" } },
    );
    expect(expOther.stdout).toContain("removed 0 deleted/archived file(s)");
    expect(expOther.stdout).toContain(
      "left 3 file(s) from another B4Work alone (3 page(s), 0 item(s))",
    );

    // On DB #1: rename pRename, delete pDelete, and edit pDirty on disk
    const core1Again = new B4WorkCore(db1Path);
    core1Again.updatePage(pRename.id, { title: "After Rename" });
    core1Again.deletePage(pDelete.id);
    core1Again.close();
    const dirtyPath = join(
      vaultDir,
      "Spaces",
      "personal",
      "Pages",
      `will-change-${pDirty.id.slice(0, 8)}.md`,
    );
    writeFileSync(dirtyPath, `${readFileSync(dirtyPath, "utf8")}\nHand edit`, "utf8");

    // Dry run reports would remove, would rename, would leave changed, and another B4Work's files
    const dryOut = await execFileAsync(
      process.execPath,
      [cliEntry, "mirror", "export", vaultDir, "--dry-run", "--db", db1Path],
      { env: { ...process.env, B4WORK_URL: "", B4WORK_TOKEN: "" } },
    );
    expect(dryOut.stdout).toContain("would remove 1 deleted/archived file(s)");
    expect(dryOut.stdout).toContain("would rename 1 file(s)");
    expect(dryOut.stdout).toContain("would leave 1 changed file(s) alone");
    expect(dryOut.stdout).toContain(
      "would leave 2 file(s) from another B4Work alone (1 page(s), 1 item(s))",
    );

    // Real export reports removed, renamed, left changed, and left from another B4Work
    const realOut = await execFileAsync(
      process.execPath,
      [cliEntry, "mirror", "export", vaultDir, "--db", db1Path],
      { env: { ...process.env, B4WORK_URL: "", B4WORK_TOKEN: "" } },
    );
    expect(realOut.stdout).toContain("removed 1 deleted/archived file(s)");
    expect(realOut.stdout).toContain("renamed 1 file(s)");
    expect(realOut.stdout).toContain("left 1 changed file(s) alone");
    expect(realOut.stdout).toContain(
      "left 2 file(s) from another B4Work alone (1 page(s), 1 item(s))",
    );
  });

  it("Issues #106 & #186 CLI: `b4work export` is lean compact JSON, `b4work import --dry-run` prints Space routing, and truncated imports exit non-zero", async () => {
    const dir = makeTempDir();
    const srcDb = join(dir, "src.sqlite");
    const dstDb = join(dir, "dst.sqlite");
    const exportFile = join(dir, "export.json");
    const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../cli.ts");

    const src = new B4WorkCore(srcDb);
    const dom = src.createSpace({ name: "Дом", template: "project" });
    const rabota = src.createSpace({ name: "Работа", template: "project" });
    src.createItem({ spaceId: dom.space.id, title: "Полить цветы" });
    src.createItem({ spaceId: dom.space.id, title: "Купить лампу" });
    src.createItem({ spaceId: rabota.space.id, title: "Позвонить" });
    src.close();

    // 1. `b4work export` writes compact JSON without events/pageRevisions/per-Space modules
    await execFileAsync(
      process.execPath,
      [cliEntry, "export", "--format", "json", "--out", exportFile, "--db", srcDb],
      { env: { ...process.env, B4WORK_URL: "", B4WORK_TOKEN: "" } },
    );
    const rawExport = readFileSync(exportFile, "utf8");
    expect(rawExport.includes("\n  ")).toBe(false);
    const parsedExport = JSON.parse(rawExport) as Record<string, unknown>;
    expect(parsedExport.events).toBeUndefined();
    expect(parsedExport.pageRevisions).toBeUndefined();

    // 2. Destination has "Работа" (slug "space"); `--dry-run` prints existing vs new Space routing
    const dst = new B4WorkCore(dstDb);
    const dstRabota = dst.createSpace({ name: "Работа", template: "project" });
    dst.createItem({ spaceId: dstRabota.space.id, title: "Отправить счёт" });
    dst.close();

    const dryRun = await execFileAsync(
      process.execPath,
      [cliEntry, "import", exportFile, "--dry-run", "--db", dstDb],
      { env: { ...process.env, B4WORK_URL: "", B4WORK_TOKEN: "" } },
    );
    expect(dryRun.stdout).toContain("1 item into Работа, which is already here");
    expect(dryRun.stdout).toContain("2 items into 1 new Space: Дом");
    expect(dryRun.stdout.indexOf("Работа, which is already here")).toBeLessThan(
      dryRun.stdout.indexOf("2 items into 1 new Space"),
    );

    // 3. Truncated CSV (>500 rows) prints ONE grouped warning AND exits non-zero on both `--dry-run` and commit!
    const bigCsvFile = join(dir, "big.csv");
    const lines = ["Title,Priority"];
    for (let i = 1; i <= 550; i += 1) lines.push(`Task ${i},medium`);
    writeFileSync(bigCsvFile, lines.join("\n"), "utf8");

    const runExpectFailure = async (extraArgs: string[]) => {
      try {
        await execFileAsync(
          process.execPath,
          [cliEntry, "import", bigCsvFile, ...extraArgs, "--db", dstDb],
          { env: { ...process.env, B4WORK_URL: "", B4WORK_TOKEN: "" } },
        );
        return { code: 0, stdout: "", stderr: "" };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
    };

    const dryTrunc = await runExpectFailure(["--dry-run"]);
    expect(dryTrunc.code).toBe(1);
    expect(dryTrunc.stdout).toContain("550 items in the file, 500 would be added");
    expect(dryTrunc.stderr).toContain("50 items were left out (limit is 500 per import).");

    const commitTrunc = await runExpectFailure([]);
    expect(commitTrunc.code).toBe(1);
    expect(commitTrunc.stderr).toContain("50 items were left out (limit is 500 per import).");
  });

  it("b4work show reports canceled/archived repeating items honestly and omits the warning for already-done archived items (#32)", async () => {
    const dbPath = join(makeTempDir(), "state.sqlite");
    const core = new B4WorkCore(dbPath);
    const { space, statuses } = core.createSpace({ name: "Home", template: "project" });
    const done = statuses.find((s) => s.group === "done");
    const canceled = statuses.find((s) => s.group === "canceled");
    if (!done || !canceled) throw new Error("Missing statuses");
    const weekly = { frequency: "weekly" as const, interval: 1, from: "scheduled" as const };

    const canceledItem = core.createItem({
      spaceId: space.id,
      title: "Water the plants",
      scheduledFor: "2026-12-28",
      repeatRule: weekly,
      statusId: canceled.id,
    });
    const archivedItem = core.createItem({
      spaceId: space.id,
      title: "Feed the cat",
      scheduledFor: "2026-12-28",
      repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
    });
    core.updateItem(archivedItem.id, { archivedAt: core.nowIso() });

    const doneThenArchived = core.createItem({
      spaceId: space.id,
      title: "Pay water bill",
      scheduledFor: "2026-12-28",
      repeatRule: weekly,
    });
    core.updateItem(doneThenArchived.id, { statusId: done.id });
    core.updateItem(doneThenArchived.id, { archivedAt: core.nowIso() });
    core.close();

    const showCanceled = makeCaptureIo();
    expect(
      await runShowCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: canceledItem.id.slice(0, 8),
        io: showCanceled.io,
      }),
    ).toBe(0);
    expect(showCanceled.getOut()).toContain("Water the plants  (canceled)");
    expect(showCanceled.getOut()).toContain("Repeat:    Weekly — won't come back while canceled");

    const showArchived = makeCaptureIo();
    expect(
      await runShowCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: archivedItem.id.slice(0, 8),
        io: showArchived.io,
      }),
    ).toBe(0);
    expect(showArchived.getOut()).toContain("Feed the cat  (archived)");
    expect(showArchived.getOut()).toContain("Repeat:    Daily — won't come back while archived");

    const showDoneArchived = makeCaptureIo();
    expect(
      await runShowCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: doneThenArchived.id.slice(0, 8),
        io: showDoneArchived.io,
      }),
    ).toBe(0);
    expect(showDoneArchived.getOut()).toContain("Pay water bill  (archived)");
    expect(showDoneArchived.getOut()).toContain("Repeat:    Weekly");
    expect(showDoneArchived.getOut()).not.toContain("won't come back");
  });
});
