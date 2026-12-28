import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { B4WorkCore, createSqliteBackup } from "@b4work/core";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import {
  inspectWorkspaceHealth,
  runAddCommand,
  runCalendarExportCommand,
  runDoctorCommand,
  runDoneCommand,
  runFocusCommand,
  runLogCommand,
  runProposalsCommand,
  runReplyCommand,
  runShowCommand,
  runTodayCommand,
  runUndoCommand,
} from "../cli-commands.ts";
import { runEmailCommand } from "../cli-email.ts";
import { helpText } from "../cli-help.ts";
import type { CliIo } from "../cliApi.ts";
import { createEmailWatcher } from "../emailWatcher.ts";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), "../cli.ts");

function makeCaptureIo(): { io: CliIo; out: () => string; err: () => string } {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
    },
    out: () => stdout,
    err: () => stderr,
  };
}

async function runCliSubprocess(args: string[]): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  try {
    const res = await execFileAsync(process.execPath, [CLI_ENTRY, ...args], {
      env: { ...process.env, B4WORK_URL: "", B4WORK_TOKEN: "", B4WORK_DB_PATH: "" },
    });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

describe("Issue #12: Plain-language CLI help, output, reply behavior, and HTTP errors", () => {
  const tempDirs: string[] = [];

  function makeTempDb(): { dir: string; dbPath: string } {
    const dir = mkdtempSync(join(tmpdir(), "b4work-issue12-"));
    tempDirs.push(dir);
    return { dir, dbPath: join(dir, "state.sqlite") };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps b4work help and per-command help in plain words with complete email/reply/search options", () => {
    const mainHelp = helpText();
    expect(mainHelp).not.toMatch(/\bcourt\b/i);
    expect(mainHelp).not.toContain("Pages & Daily Logs");
    expect(mainHelp).not.toContain("<id-or-prefix>");
    expect(mainHelp).not.toContain("<slug>");

    const commandsToCheck = [
      "today",
      "add",
      "search",
      "inbox",
      "done",
      "show",
      "reply",
      "handoff",
      "wait",
      "approvals",
      "log",
      "focus",
      "undo",
      "mirror",
      "doctor",
      "email",
      "calendar",
      "trash",
      "backup",
      "import",
    ];
    for (const cmd of commandsToCheck) {
      const text = helpText(cmd);
      expect(text, `help ${cmd}`).not.toMatch(/\bcourt\b/i);
      expect(text, `help ${cmd}`).not.toContain("<id-or-prefix>");
      expect(text, `help ${cmd}`).not.toContain("<slug>");
      expect(text, `help ${cmd}`).not.toContain("Pages & Daily Logs");
    }

    const emailHelp = helpText("email");
    for (const expected of [
      "--address",
      "--password-file",
      "--from",
      "--folder",
      "--space",
      "--since",
      "--imap-host",
      "--imap-port",
      "--auth-server",
      "b4work email agent off",
    ]) {
      expect(emailHelp).toContain(expected);
    }

    const replyHelp = helpText("reply");
    expect(replyHelp).toContain("--keep");
    expect(replyHelp).toContain("--done");
    expect(replyHelp).toMatch(/agent/i);

    const addHelp = helpText("add");
    expect(addHelp).toContain("--space <name|none>");
    expect(addHelp).toContain("waiting for");

    const searchHelp = helpText("search");
    expect(searchHelp).toContain("--space <name|none>");

    const mirrorHelp = helpText("mirror");
    expect(mirrorHelp).toMatch(/Markdown folder/i);
  });

  it("formats show, focus, log, approvals, doctor, backup list, today, add, done, and undo in plain words", async () => {
    const { dbPath } = makeTempDb();
    const core = new B4WorkCore(dbPath);
    const { space } = core.createSpace({ name: "Sample Project", template: "project" });
    const item = core.createItem({
      spaceId: space.id,
      title: "Order the paint",
      scheduledFor: "2026-12-26",
      dueAt: "2026-12-26T23:59:59.000Z",
    });
    core.askHuman({
      itemId: item.id,
      question: "Order the paint from the shop in town?",
      answers: ["Yes (Recommended)", "No"],
    });
    const repeating = core.createItem({
      spaceId: space.id,
      title: "Rinse the filter",
      scheduledFor: "2026-12-24",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
    });
    core.createProposal({
      kind: "command",
      commandId: "habits.log",
      title: "Log habit",
      payload: { habitId: "00000000-0000-4000-8000-000000000001", dateKey: "2026-12-24" },
      requestedBy: "claude-code",
    });
    createSqliteBackup(core);
    core.close();

    // 1. `b4work show`: no ID/version line, human Due/Scheduled dates, plain Waiting label
    const showBuf = makeCaptureIo();
    expect(
      await runShowCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: item.id.slice(0, 6),
        io: showBuf.io,
      }),
    ).toBe(0);
    expect(showBuf.out()).not.toContain(`ID:        ${item.id}`);
    expect(showBuf.out()).not.toContain("(v");
    expect(showBuf.out()).not.toContain("2026-12-26T23:59:59.000Z");
    expect(showBuf.out()).toMatch(/Due:\s+Sat, Dec 26/);
    expect(showBuf.out()).toMatch(/Waiting:\s+Needs me/);
    expect(showBuf.out()).toContain('Answers:   "Yes" (recommended), "No"');

    // 2. `b4work show zzzzzz`: plain message instead of "Invalid item ID or prefix"
    const badShowBuf = makeCaptureIo();
    expect(
      await runShowCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: "zzzzzz",
        io: badShowBuf.io,
      }),
    ).toBe(1);
    expect(badShowBuf.err()).toBe('No item starts with "zzzzzz".\n');

    // 3. `b4work focus` when idle: plain sentence, no "Focus IDLE:"
    const focusBuf = makeCaptureIo();
    expect(
      await runFocusCommand({
        dbPath,
        explicitDbFlag: true,
        subcommand: "status",
        dateKey: "2026-12-24",
        io: focusBuf.io,
      }),
    ).toBe(0);
    expect(focusBuf.out()).toContain("No focus timer is running.");
    expect(focusBuf.out()).not.toContain("Focus IDLE");
    expect(focusBuf.out()).not.toContain("session(s)");

    // 4. `b4work log`: no `[v1]` when reading, no `, v1` or `(direct SQLite)` when appending
    const logWriteBuf = makeCaptureIo();
    expect(
      await runLogCommand({
        dbPath,
        explicitDbFlag: true,
        dateKey: "2026-12-24",
        text: "Finished the paint check",
        io: logWriteBuf.io,
      }),
    ).toBe(0);
    expect(logWriteBuf.out()).not.toContain("direct SQLite");
    expect(logWriteBuf.out()).not.toMatch(/,\s*v\d+/);
    const logReadBuf = makeCaptureIo();
    expect(
      await runLogCommand({
        dbPath,
        explicitDbFlag: true,
        dateKey: "2026-12-24",
        io: logReadBuf.io,
      }),
    ).toBe(0);
    expect(logReadBuf.out()).not.toMatch(/\[v\d+\]/);
    expect(logReadBuf.out()).toContain("Finished the paint check");

    // 5. `b4work approvals`: plain list without `[pending]` or raw `commandId`
    const approvalsBuf = makeCaptureIo();
    expect(
      await runProposalsCommand({
        dbPath,
        explicitDbFlag: true,
        subcommand: "list",
        io: approvalsBuf.io,
      }),
    ).toBe(0);
    expect(approvalsBuf.out()).toContain("Approvals waiting (1)");
    expect(approvalsBuf.out()).toContain("Log habit · Claude Code");
    expect(approvalsBuf.out()).not.toContain("[pending]");
    expect(approvalsBuf.out()).not.toContain("habits.log");

    // 6. `b4work today --date 2026-12-26`: heading uses date, shows suggested answers under Needs me, plain approvals
    const todayBuf = makeCaptureIo();
    expect(
      await runTodayCommand({
        dbPath,
        explicitDbFlag: true,
        dateKey: "2026-12-26",
        io: todayBuf.io,
      }),
    ).toBe(0);
    expect(todayBuf.out()).toContain("Plan for Sat, Dec 26");
    expect(todayBuf.out()).not.toContain("Plan for today");
    expect(todayBuf.out()).toContain('Answers: "Yes" (recommended), "No"');
    expect(todayBuf.out()).toContain("Log habit · Claude Code");
    expect(todayBuf.out()).not.toContain("habits.log");

    // 7. Unknown Space lists display names ("Sample Project"), not slugs ("sample-project")
    const badSpaceBuf = makeCaptureIo();
    expect(
      await runAddCommand({
        dbPath,
        explicitDbFlag: true,
        rawText: "Test item",
        spaceFlag: "missing",
        io: badSpaceBuf.io,
      }),
    ).toBe(1);
    expect(badSpaceBuf.err()).toContain("Sample Project");
    expect(badSpaceBuf.err()).not.toContain("sample-project");

    // 8. `b4work add` with unmatched `#home` warns clearly on stderr
    const unmatchedBuf = makeCaptureIo();
    expect(
      await runAddCommand({
        dbPath,
        explicitDbFlag: true,
        rawText: "Call the bank tomorrow #home",
        todayKeyOverride: "2026-12-24",
        io: unmatchedBuf.io,
      }),
    ).toBe(0);
    expect(unmatchedBuf.out()).toContain('Call the bank #home"');
    expect(unmatchedBuf.out()).not.toContain("direct SQLite");
    expect(unmatchedBuf.err()).toContain("#home");
    expect(unmatchedBuf.err()).toMatch(/didn't match any Space or label/i);

    // 9. `b4work done` on a repeating item reports the next occurrence, and `b4work undo` describes it cleanly
    const doneRepeatBuf = makeCaptureIo();
    expect(
      await runDoneCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: repeating.id.slice(0, 6),
        io: doneRepeatBuf.io,
      }),
    ).toBe(0);
    expect(doneRepeatBuf.out()).toContain("Completed [");
    expect(doneRepeatBuf.out()).toContain('"Rinse the filter"');
    expect(doneRepeatBuf.out()).toContain("Next one is for Thu, Dec 31");

    const undoRepeatBuf = makeCaptureIo();
    expect(
      await runUndoCommand({
        dbPath,
        explicitDbFlag: true,
        io: undoRepeatBuf.io,
      }),
    ).toBe(0);
    expect(undoRepeatBuf.out()).toContain(
      'Undid: Completed "Rinse the filter" and its next occurrence',
    );
    expect(undoRepeatBuf.out()).not.toContain("(+1 more)");
    expect(undoRepeatBuf.out()).not.toContain("direct SQLite");

    // 10. `b4work doctor` uses plain checks and does NOT warn on tokens before B4Work has started
    const report = inspectWorkspaceHealth(dbPath);
    expect(report.ok).toBe(true);
    expect(report.checks.find((c) => c.id === "token_daemon")?.status).toBe("ok");
    expect(report.checks.find((c) => c.id === "token_agent")?.status).toBe("ok");
    const docBuf = makeCaptureIo();
    expect(runDoctorCommand({ dbPath, io: docBuf.io })).toBe(0);
    expect(docBuf.out()).toContain("The data file is whole");
    expect(docBuf.out()).toContain("The links in the data file are intact");
    expect(docBuf.out()).toContain("The search index is up to date");
    expect(docBuf.out()).toContain("Overall: Everything looks good");
    expect(docBuf.out()).not.toContain("SQLite integrity_check");
    expect(docBuf.out()).not.toContain("[WARN] Sign-in key");
    expect(docBuf.out()).not.toContain("[WARN] Agent key");

    // 11. `b4work backup list` shows KB and local time instead of raw bytes and ISO UTC
    const backupList = await runCliSubprocess(["backup", "list", "--db", dbPath]);
    expect(backupList.code).toBe(0);
    expect(backupList.stdout).toMatch(/\d+(?:\.\d+)?\s+(?:B|KB|MB)/);
    expect(backupList.stdout).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
  });

  it("aligns b4work reply with the app: defaults to agent handback, supports --keep/--done, and refuses items not waiting on me", async () => {
    const { dbPath } = makeTempDb();
    const core = new B4WorkCore(dbPath);
    const { space } = core.createSpace({ name: "Studio", template: "project" });
    const q1 = core.createItem({ spaceId: space.id, title: "Order the brushes" });
    const q2 = core.createItem({ spaceId: space.id, title: "Pick the varnish" });
    const q3 = core.createItem({ spaceId: space.id, title: "Sign off mockup" });
    const plain = core.createItem({ spaceId: space.id, title: "Clean the bench" });
    core.askHuman({ itemId: q1.id, question: "From the shop in town?" });
    core.askHuman({ itemId: q2.id, question: "Matte or satin?" });
    core.askHuman({ itemId: q3.id, question: "Looks good?" });
    core.close();

    // 1. Default `b4work reply <id> "<answer>"` hands back to agent with app wording
    const defaultReply = makeCaptureIo();
    expect(
      await runReplyCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: q1.id.slice(0, 6),
        body: "Yes, from town",
        io: defaultReply.io,
      }),
    ).toBe(0);
    expect(defaultReply.out()).toBe('Replied, and "Order the brushes" is with the agent again.\n');

    const check1 = new B4WorkCore(dbPath);
    expect(check1.getItem(q1.id)?.waitingOn).toBe("agent");
    check1.close();

    // 2. `--keep` takes the item back (waitingOn: null) with app wording
    const keepReply = await runCliSubprocess([
      "reply",
      q2.id.slice(0, 6),
      "I will pick it up myself",
      "--keep",
      "--db",
      dbPath,
    ]);
    expect(keepReply.code).toBe(0);
    expect(keepReply.stdout).toBe('Replied to "Pick the varnish".\n');
    const check2 = new B4WorkCore(dbPath);
    expect(check2.getItem(q2.id)?.waitingOn).toBeNull();
    check2.close();

    // 3. `--done` completes the item with app wording
    const doneReply = await runCliSubprocess([
      "reply",
      q3.id.slice(0, 6),
      "Looks good!",
      "--done",
      "--db",
      dbPath,
    ]);
    expect(doneReply.code).toBe(0);
    expect(doneReply.stdout).toBe('Replied, and completed "Sign off mockup".\n');
    const check3 = new B4WorkCore(dbPath);
    expect(check3.getItem(q3.id)?.completedAt).not.toBeNull();
    check3.close();

    // 4. Replying to an item that is NOT waiting for an answer refuses cleanly without adding a comment
    const bogusReply = makeCaptureIo();
    expect(
      await runReplyCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: plain.id.slice(0, 6),
        body: "Hello there",
        io: bogusReply.io,
      }),
    ).toBe(1);
    expect(bogusReply.err()).toContain("isn't waiting for an answer");
    const check4 = new B4WorkCore(dbPath);
    expect(check4.listItemComments(plain.id)).toHaveLength(0);
    check4.close();

    // 5. When Agents is off for the Space, default reply clears waitingOn instead of failing
    const offCore = new B4WorkCore(dbPath);
    offCore.setModuleConfig("agents", { spaceId: space.id, enabled: false });
    const qOff = offCore.createItem({
      spaceId: space.id,
      title: "Email follow-up",
      waitingOn: "me",
      waitingNote: "New email: Ready?",
    });
    offCore.close();

    const offReply = makeCaptureIo();
    expect(
      await runReplyCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: qOff.id.slice(0, 6),
        body: "Handled",
        io: offReply.io,
      }),
    ).toBe(0);
    expect(offReply.out()).toBe('Replied to "Email follow-up".\n');
  });

  it("gives unified module-off errors, --password-file guidance on email setup, and plain HTTP validation/auth errors", async () => {
    const { dir, dbPath } = makeTempDb();
    const core = new B4WorkCore(dbPath);
    core.setModuleConfig("pages", { globalMode: "disabled" });
    core.setModuleConfig("calendar", { globalMode: "disabled" });

    const TOK = "issue12-http-token";
    const emailWatcher = createEmailWatcher(core, { dataDir: dir });
    const app = createApp(core, { authToken: TOK, emailWatcher });

    // 1. Plain HTTP Zod validation errors (invalid enum & invalid type)
    const badEnumRes = await app.request("/api/items", {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOK}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Test", priority: "super" }),
    });
    expect(badEnumRes.status).toBe(400);
    const badEnumBody = (await badEnumRes.json()) as {
      code: string;
      error: string;
      issues: unknown[];
    };
    expect(badEnumBody.code).toBe("VALIDATION");
    expect(badEnumBody.issues.length).toBeGreaterThan(0);
    expect(badEnumBody.error).not.toBe("Validation error");
    expect(badEnumBody.error).not.toMatch(/Invalid enum|expected one of/i);
    expect(badEnumBody.error).toContain("Priority");

    // 2. Plain auth error on wrong session token
    const badAuthRes = await app.request("/api/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "wrong-token" }),
    });
    expect(badAuthRes.status).toBe(401);
    const badAuthBody = (await badAuthRes.json()) as { error: string; code: string };
    expect(badAuthBody.code).toBe("UNAUTHORIZED");
    expect(badAuthBody.error).toContain("daemon.token");
    expect(badAuthBody.error).not.toBe("Invalid token");

    // 3. Unified module-off wording on CLI (Pages called "Pages", not "Pages & Daily Logs")
    const logOffBuf = makeCaptureIo();
    expect(await runLogCommand({ dbPath, explicitDbFlag: true, io: logOffBuf.io })).toBe(1);
    expect(logOffBuf.err()).toBe(
      "Pages is off. Turn it on in the app, under Settings → Modules.\n",
    );

    const calOffBuf = makeCaptureIo();
    expect(await runCalendarExportCommand({ dbPath, explicitDbFlag: true, io: calOffBuf.io })).toBe(
      1,
    );
    expect(calOffBuf.err()).toBe(
      "Calendar is off. Turn it on in the app, under Settings → Modules.\n",
    );

    // 4. `b4work email setup` without password appends --password-file guidance
    const srv = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => srv.once("listening", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const emailBuf = makeCaptureIo();
      const rc = await runEmailCommand({
        dbPath,
        explicitHttpTarget: true,
        envUrl: `http://127.0.0.1:${port}`,
        envToken: TOK,
        positionals: ["setup"],
        flags: new Map([
          ["--address", "tasks@example.com"],
          ["--from", "alex@example.com"],
        ]),
        io: emailBuf.io,
      });
      expect(rc).toBe(1);
      expect(emailBuf.err()).toContain("--password-file <file>");
    } finally {
      srv.close();
      core.close();
    }
  });
});
