import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EmailStatus } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { canRunTitle, runEmailCommand } from "../cli-email.ts";
import { readEmailAgent } from "../emailAgent.ts";
import type { InboxEmail, MailboxLogin } from "../emailMailbox.ts";
import { createEmailWatcher, type EmailWatcher } from "../emailWatcher.ts";
import { findProgram } from "../programs.ts";

const TOKEN = "cli-email-token";
const isWindows = process.platform === "win32";

describe("b4work email", () => {
  let dir: string;
  let passwordFile: string;
  let core: B4WorkCore;
  let watcher: EmailWatcher;
  let server: ReturnType<typeof serve>;
  let logins: MailboxLogin[];
  let loginError: Error | null;
  let inbox: InboxEmail[];

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    dir = mkdtempSync(join(tmpdir(), "b4work-cli-email-"));
    passwordFile = join(dir, "password.txt");
    writeFileSync(passwordFile, "secret\n");
    core = new B4WorkCore(join(dir, "state.sqlite"));
    logins = [];
    loginError = null;
    inbox = [];
    watcher = createEmailWatcher(core, {
      dataDir: dir,
      openMailbox: async (login) => {
        logins.push(login);
        if (loginError) throw loginError;
        return {
          list: async () => inbox,
          // Nothing shows that these are really from Alex
          readHeaders: async (uid) => Buffer.from(`From: alex@example.com\nSubject: ${uid}`),
          read: async () => null,
          listThread: async () => [],
          checkFolder: async () => {},
          file: async () => {},
          isConnected: () => true,
          close: async () => {},
        };
      },
    });
    const app = createApp(core, { authToken: TOKEN, emailWatcher: watcher });
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
  });

  afterEach(async () => {
    watcher.stop();
    await new Promise((resolve) => server.close(resolve));
    core.close();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function run(
    positionals: string[],
    flags: Record<string, string> = {},
    more: Partial<Parameters<typeof runEmailCommand>[0]> = {},
  ) {
    let out = "";
    const append = (text: string) => {
      out += text;
    };
    const code = await runEmailCommand({
      positionals,
      flags: new Map(Object.entries(flags)),
      dbPath: join(dir, "state.sqlite"),
      explicitHttpTarget: true,
      envUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      envToken: TOKEN,
      io: { stdout: append, stderr: append },
      ...more,
    });
    return { code, out };
  }
  const setup = (flags: Record<string, string> = {}) =>
    run(["setup"], {
      "--address": "tasks@example.com",
      "--from": "alex@example.com, sam@example.com",
      "--password-file": passwordFile,
      ...flags,
    });

  it("connects a mailbox and checks it right away", async () => {
    const { space } = core.createSpace({ name: "House", template: "project" });
    expect((await run([])).out).toMatch(/^Email: off\. No mailbox is connected\.\n\nUsage:/);

    const { code, out } = await setup({
      "--folder": "Finished",
      "--space": "house",
      "--since": "2026-12-01",
    });
    expect(code, out).toBe(0);
    expect(out).toMatch(/^Checked the mailbox: 0 new, 0 updated, 0 filed\.\nEmail: on\n/);
    expect(out).toContain("Approved senders: alex@example.com, sam@example.com\n");
    expect(out).toContain("New items go to: House\n");
    expect(out).toContain("Finished threads move to: Finished\n");
    expect(out).toContain("Mail counts from: 2026-12-01 00:00\n");
    expect(out).not.toContain("secret");
    expect(logins).toMatchObject([{ host: "imap.gmail.com", password: "secret" }]);
    expect(watcher.getStatus().settings).toMatchObject({ spaceId: space.id, enabled: true });

    // Later changes keep the rest, the password included
    expect((await run(["setup"], { "--space": "intake" })).out).toContain(
      "New items go to: Intake",
    );
    const off = await run(["off"]);
    expect(off.out).toMatch(/^Email: off\n {2}Mailbox: tasks@example\.com/);
    expect(off.out).toContain("Password: still saved on this computer");
    expect(await run(["check"])).toMatchObject({ code: 1 });
    expect((await run(["on"])).out).toMatch(/^Email: on\n/);
    expect((await run(["check"])).out).toBe("Checked the mailbox: 0 new, 0 updated, 0 filed.\n");
    const { email } = JSON.parse((await run(["status"], {}, { json: true })).out) as {
      email: EmailStatus;
    };
    expect(email).toMatchObject({ hasPassword: true, settings: { doneFolder: "Finished" } });
  });

  it("lists the newest mail it left alone, and counts the rest", async () => {
    inbox = Array.from({ length: 25 }, (_, i) => ({
      uid: i + 1,
      messageKey: `message-${i + 1}`,
      threadKey: `thread-${i + 1}`,
      receivedAt: new Date(2026, 11, 22, 10, i).toISOString(),
    }));
    const { out } = await setup();
    const [first, ...others] =
      out.split("Left in the Inbox without an item:\n")[1]?.trim().split("\n") ?? [];
    expect(first).toMatch(/^- 2026-12-22 10:24, alex@example\.com, "25"\. The mail server/);
    expect(others).toHaveLength(20);
    expect(others.at(-1)).toBe("    - and 5 older ones, which --json lists too");
  });

  it("explains what is wrong with a setup", async () => {
    expect(await setup({ "--from": "alex" })).toEqual({
      code: 1,
      out: "Enter each approved sender's full address, such as alex@example.com.\n",
    });
    expect((await setup({ "--imap-port": "imaps", "--folder": "Inbox" })).out).toBe(
      "Enter the port as a number from 1 to 65535. Choose a folder other than the Inbox for finished threads.\n",
    );
    expect((await setup({ "--since": "yesterday" })).out).toMatch(/Invalid --since "yesterday"/);
    expect((await setup({ "--space": "nowhere" })).out).toBe(
      'There is no Space called "nowhere". There are no Spaces yet (or use "intake").\n',
    );
    expect((await setup({ "--imap-host": "imap.example.com" })).out).toMatch(
      /Authentication-Results/,
    );
    expect(watcher.getStatus().settings.enabled).toBe(false);

    loginError = new Error("The server refused the login.");
    expect(await setup()).toEqual({
      code: 1,
      out: "Saved, but the first check failed. The server refused the login.\n",
    });
    expect((await run([])).out).toContain("Problem: The server refused the login.\n");
  });

  it("refuses flags and words it doesn't know", async () => {
    expect((await run(["check"], { "--from": "a@example.com" })).out).toMatch(
      /^--from doesn't go with "b4work email check"\.\nUsage:/,
    );
    expect(await run(["unknown"])).toMatchObject({ code: 1 });
    expect(await run(["off", "now"])).toMatchObject({ code: 1 });
    expect(await run(["remove", "now"])).toMatchObject({ code: 1 });
  });

  it("removes the mailbox, deletes password and log, keeps items, and reminds about Google", async () => {
    expect(await run(["remove"])).toEqual({ code: 0, out: "No mailbox is connected.\n" });

    const { code: setupCode } = await setup();
    expect(setupCode).toBe(0);
    const existing = core.createItem({ title: "From email" });
    await run(["agent", "node", "run.js"]);
    writeFileSync(join(dir, "email-agent.log"), "secret mail excerpt\n");
    expect(existsSync(join(dir, "email.password"))).toBe(true);
    expect(existsSync(join(dir, "email-agent.log"))).toBe(true);
    expect(existsSync(join(dir, "email-agent.json"))).toBe(true);

    const removed = await run(["remove"]);
    expect(removed.code).toBe(0);
    expect(removed.out).toContain(
      "Mailbox removed. Items that already came from email stay in B4Work.",
    );
    expect(removed.out).toContain(
      "Also delete the app password in your Google account: https://myaccount.google.com/apppasswords",
    );
    expect(existsSync(join(dir, "email.password"))).toBe(false);
    expect(existsSync(join(dir, "email-agent.log"))).toBe(false);
    expect(existsSync(join(dir, "email-agent.json"))).toBe(false);
    expect(watcher.getStatus()).toMatchObject({
      settings: { enabled: false, address: "", approvedSenders: [] },
      hasPassword: false,
      agent: null,
    });
    expect(core.getItem(existing.id)?.title).toBe("From email");

    // Non-Gmail provider prints provider reminder instead of Google link
    expect(
      (
        await setup({
          "--imap-host": "imap.example.com",
          "--auth-server": "mx.example.com",
        })
      ).code,
    ).toBe(0);
    const nonGmailRemoved = await run(["remove"]);
    expect(nonGmailRemoved.code).toBe(0);
    expect(nonGmailRemoved.out).toContain(
      "Also revoke the app password with your mail provider (imap.example.com).",
    );
    expect(nonGmailRemoved.out).not.toContain("myaccount.google.com");

    // JSON output returns the reset status
    expect((await setup()).code).toBe(0);
    const jsonRemoved = await run(["remove"], {}, { json: true });
    expect(jsonRemoved.code).toBe(0);
    expect(JSON.parse(jsonRemoved.out)).toMatchObject({
      email: { hasPassword: false, settings: { enabled: false, address: "" } },
    });
    expect(existsSync(join(dir, "email.password"))).toBe(false);
  });

  it.runIf(isWindows)("doesn't pass an email's subject to a command on Windows", async () => {
    const { code, out } = await run(["agent", "node", "run.js", "--title", "{title}"]);
    expect({ code, out }).toEqual({
      code: 1,
      out: "On Windows, the command can't contain {title}.\n",
    });
  });

  it.skipIf(isWindows)("only takes a command that can't run an email's subject", async () => {
    for (const command of [
      ["sh", "-c", "run {title}"],
      ["sh", "-c", "{title}"],
      ["sh", "-cx", "{title}"],
      ["bash", "-lc", "{title}"],
      ["bash", "-cl", "{title}"],
      ["bash", "-c", "-l", "{title}"],
      ["bash", "-c", "-o", "errexit", "{title}"],
      ["bash", "-c", "--", "{title}"],
      ["zsh", "-cf", "{title}"],
      ["python3", "-c", "{title}"],
      ["node", "--eval={title}"],
      ["node", "-p", "{title}"],
      ["node", "--print={title}"],
      ["awk", "{title}"],
      ["awk", "-F,", "{title}"],
      ["osascript", "-e", "{title}"],
      ["perl", "-E", "{title}"],
      ["env", "{title}"],
      ["env", "-S", "{title}"],
      ["env", "FOO=1", "bash", "-cl", "{title}"],
      ["env", "/bin/bash", "-c", "--", "run '{title}'"],
      ["osascript", "-e", 'do shell script "run {title}"'],
      ["osascript", "-e", "beep", "-e", "{title}"],
      ["env", "-u", "FOO", "nohup", "bash", "-c", "-l", "{title}"],
      ["/usr/bin/ssh", "workstation", "run", "{title}"],
      ["nohup", "ssh", "workstation", "run", "--title", "{title}"],
      ["sh", "-c", 'ssh workstation run "$1"', "sh", "{title}"],
      ["{title}"],
    ]) {
      expect(await run(["agent", ...command])).toMatchObject({
        code: 1,
        out: expect.stringMatching(/^This could run what an email's subject says\./),
      });
    }
    expect(readEmailAgent(dir)).toBeNull();
    for (const command of [
      ["sh", "-c", 'run "$1"', "sh", "{title}"],
      ["nohup", "bash", "-x", "run.sh", "{title}"],
      ["env", "FOO=1", "node", "--no-warnings", "run.js", "-p", "{title}"],
      ["node", "run.js", "-title", "{title}", "--key", ".ssh/key"],
      ["node", "run.js", "--title={title}"],
    ]) {
      expect(await run(["agent", ...command])).toMatchObject({ code: 0 });
    }
  });

  it("blocks Windows paths, case variants, and Windows/modern shells and interpreters in canRunTitle on all platforms", () => {
    for (const unsafe of [
      ["cmd", "/c", "{title}"],
      ["CMD.EXE", "/d", "/s", "/c", "{title}"],
      ["C:\\Windows\\System32\\cmd.exe", "/k", "echo", "{title}"],
      ["powershell", "-Command", "{title}"],
      ["PowerShell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "{title}"],
      ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-c", "{title}"],
      ["pwsh", "-EncodedCommand", "{title}"],
      ["pwsh", "-File", "{title}"],
      ["cscript", "//Nologo", "{title}"],
      ["C:\\Windows\\System32\\wscript.exe", "//E:jscript", "{title}"],
      ["bun", "{title}"],
      ["bun.exe", "-e", "{title}"],
      ["bun", "run", "{title}"],
      ["bun", "x", "{title}"],
      ["deno", "{title}"],
      ["deno.exe", "eval", "{title}"],
      ["deno", "run", "--allow-read", "{title}"],
      ["C:\\Program Files\\nodejs\\node.exe", "-e", "{title}"],
      ["C:\\Python312\\python3.exe", "-c", "{title}"],
      ["C:\\Git\\bin\\bash.exe", "-lc", "{title}"],
      ["C:\\Windows\\System32\\OpenSSH\\ssh.exe", "box", "run", "{title}"],
      ["ENV", "{title}"],
      ["C:\\tools\\env.exe", "NODE", "-e", "{title}"],
    ]) {
      expect(canRunTitle(unsafe), JSON.stringify(unsafe)).toBe(true);
    }

    for (const safe of [
      ["bun", "run", "agent.ts", "--title", "{title}"],
      ["deno", "run", "--allow-read", "agent.ts", "{title}"],
      ["pwsh", "-NoProfile", "-File", "agent.ps1", "--title", "{title}"],
      ["cscript", "//Nologo", "agent.js", "{title}"],
      ["C:\\Program Files\\nodejs\\node.exe", "run.js", "--title", "{title}"],
      ["my-agent", "-s", "{title}"],
    ]) {
      expect(canRunTitle(safe), JSON.stringify(safe)).toBe(false);
    }
  });

  it("needs B4Work to be running", async () => {
    const { code, out } = await run(["status"], {}, { envUrl: "http://127.0.0.1:9" });
    expect(code).toBe(1);
    expect(out).toMatch(/No B4Work daemon is running/);
  });

  it("sets the command that starts an agent, on this computer only", async () => {
    expect((await run(["agent"])).out).toBe("New mail doesn't start an agent.\n");
    expect((await run(["agent"], { "--max-per-hour": "3" })).out).toMatch(/^Add the command/);
    expect((await run(["agent", "no-such-program"])).out).toBe(
      "Program not found: no-such-program\n",
    );

    const args = ["my run.js", "--title", isWindows ? "title" : "{title}", ""];
    const { out } = await run(["agent", "node", ...args]);
    // The mail server's clock may be a few minutes behind
    expect(out).toMatch(
      /^New mail starts an agent, at most 10 an hour, for mail from 2026-12-22 11:50 on:/,
    );
    expect(out).toContain(` "my run.js" --title ${args[2]} ""\n`);
    const agent = readEmailAgent(dir);
    expect(agent?.command).toEqual([findProgram("node"), ...args]);
    expect(watcher.getStatus().agent).toEqual({ program: "node", maxPerHour: 10 });

    // A new limit leaves the command and the start date alone
    await run(["agent"], { "--max-per-hour": "3" });
    expect(readEmailAgent(dir)).toEqual({ ...agent, maxPerHour: 3 });
    expect((await run(["agent"], { "--max-per-hour": "0" })).out).toMatch(/Expected 1 to 100/);
    expect((await run(["agent", "off"], {}, { envUrl: "https://b4work.example.com" })).out).toMatch(
      /^Run this on b4work\.example\.com/,
    );
    expect(readEmailAgent(dir)).not.toBeNull();

    writeFileSync(join(dir, "email-agent.json"), "{");
    expect((await run(["agent"])).out).toMatch(/is damaged/);
    expect((await run(["agent", "off"])).out).toBe("New mail doesn't start an agent.\n");
    expect(readEmailAgent(dir)).toBeNull();

    // Turning the agent off also removes email-agent.log when present
    await run(["agent", "node", "run.js"]);
    const logFile = join(dir, "email-agent.log");
    writeFileSync(logFile, "agent transcript\n");
    expect((await run(["agent", "off"])).out).toBe(
      "New mail doesn't start an agent. Removed email-agent.log.\n",
    );
    expect(readEmailAgent(dir)).toBeNull();
    expect(existsSync(logFile)).toBe(false);
  });
});
