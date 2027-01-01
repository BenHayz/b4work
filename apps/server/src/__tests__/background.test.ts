import { ChildProcess, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backgroundOf, buildLaunchEnv, type Job } from "../background.ts";

describe("running in the background", () => {
  let home: string;
  let commands: string[];
  /** Programs that fail, as the start of their command line. */
  let failing: string[];
  /** What the other programs print. */
  let answer: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "b4work-background-"));
    commands = [];
    failing = [];
    answer = "";
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function backgroundOn(platform: NodeJS.Platform, job: Partial<Job> = {}) {
    const computer = {
      platform,
      home,
      run(program: string, args: string[]) {
        const command = [program, ...args].join(" ");
        commands.push(command);
        const ok = !failing.some((start) => command.startsWith(start));
        return { ok, output: ok ? answer : "It isn't allowed\n" };
      },
      launch: () => new ChildProcess(),
    };
    const background = backgroundOf(computer, {
      node: "/usr/bin/node",
      command: "/home/alex/.b4work/app/b4work.mjs",
      path: "/usr/bin:/bin",
      log: "/home/alex/.b4work/daemon.log",
      ...job,
    });
    commands = [];
    return background;
  }

  describe("on macOS", () => {
    const plist = () => join(home, "Library/LaunchAgents/com.b4work.daemon.plist");

    it("describes the job for launchd", () => {
      backgroundOn("darwin", { command: "/Users/alex & <co>/b4work.mjs" }).register();
      const job = readFileSync(plist(), "utf8");
      expect(job).toContain("<string>/usr/bin/node</string>");
      expect(job).toContain("<string>/Users/alex &#38; &#60;co&#62;/b4work.mjs</string>");
      expect(job).toContain("<key>KeepAlive</key><true/>");
      if (process.platform === "darwin") {
        expect(spawnSync("plutil", ["-lint", plist()]).status).toBe(0);
      }
    });

    it("takes a registration back", () => {
      const undoFirst = backgroundOn("darwin", { node: "/old/node" }).register();
      const undoSecond = backgroundOn("darwin", { node: "/new/node" }).register();
      undoSecond();
      expect(readFileSync(plist(), "utf8")).toContain("/old/node");
      undoFirst();
      expect(existsSync(plist())).toBe(false);
    });

    it("waits until the old job is gone before the next can start", async () => {
      const background = backgroundOn("darwin");
      failing = ["launchctl print"];
      await background.stop();
      background.start();
      const domain = `gui/${userInfo().uid}`;
      expect(commands).toEqual([
        `launchctl bootout ${domain}/com.b4work.daemon`,
        `launchctl print ${domain}/com.b4work.daemon`,
        `launchctl bootstrap ${domain} ${plist()}`,
      ]);
    });

    it("notices that B4Work ended with an error", () => {
      const background = backgroundOn("darwin");
      answer = '{ "LastExitStatus" = 0; "PID" = 65056; };';
      expect(background.hasFailed()).toBe(false);
      answer = '{ "LastExitStatus" = 256; };';
      expect(background.hasFailed()).toBe(true);
      answer = '{ "LastExitStatus" = 256; "PID" = 65057; };'; // It got another try
      expect(background.hasFailed()).toBe(false);
    });

    it("says which command failed, and why", () => {
      failing = ["launchctl bootstrap"];
      expect(() => backgroundOn("darwin").start()).toThrow(
        /^This command failed: launchctl bootstrap gui.+\nIt isn't allowed$/,
      );
    });
  });

  describe("on Linux", () => {
    const unit = () => join(home, ".config/systemd/user/b4work.service");

    it("describes the job for systemd", () => {
      const background = backgroundOn("linux", {
        command: '/home/alex/100% "$HOME"/b4work.mjs',
        path: "/opt/$x%y:/bin",
      });
      background.register();
      const lines = readFileSync(unit(), "utf8").split("\n");
      expect(lines).toContain(
        'ExecStart="/usr/bin/node" "/home/alex/100%% \\"$$HOME\\"/b4work.mjs" serve',
      );
      expect(lines).toContain('Environment="PATH=/opt/$x%%y:/bin"');
      expect(commands).toEqual([
        "systemctl --user daemon-reload",
        "systemctl --user enable b4work.service",
      ]);
    });

    it("takes a registration back", () => {
      const undoFirst = backgroundOn("linux", { node: "/old/node" }).register();
      const undoSecond = backgroundOn("linux", { node: "/new/node" }).register();
      commands = [];
      undoSecond();
      expect(readFileSync(unit(), "utf8")).toContain("/old/node");
      expect(commands).toEqual(["systemctl --user daemon-reload"]);
      undoFirst();
      expect(existsSync(unit())).toBe(false);
      expect(commands).toContain("systemctl --user disable b4work.service");
    });

    it("notices that B4Work ended with an error", () => {
      const background = backgroundOn("linux");
      answer = "SubState=running\n";
      expect(background.hasFailed()).toBe(false);
      answer = "SubState=auto-restart\n";
      expect(background.hasFailed()).toBe(true);
    });

    it("can't start at login without systemd, and still starts by hand", () => {
      failing = ["systemctl"];
      const background = backgroundOn("linux", { command: import.meta.filename });
      expect(background.startsAtLogin).toBe(false);
      expect(background.isRegistered()).toBe(true);
      background.register()();
      background.start();
      expect(commands).toEqual([]);
    });

    it("throws and rolls back the systemd unit file when daemon-reload or enable fails", () => {
      // Fresh install failure on enable removes the written unit file
      failing = ["systemctl --user enable"];
      expect(() => backgroundOn("linux", { node: "/new/node" }).register()).toThrow(
        /systemctl --user enable b4work\.service/,
      );
      expect(existsSync(unit())).toBe(false);

      // Upgrade failure on daemon-reload restores the previous unit file
      failing = [];
      backgroundOn("linux", { node: "/old/node" }).register();
      failing = ["systemctl --user daemon-reload"];
      expect(() => backgroundOn("linux", { node: "/broken/node" }).register()).toThrow(
        /systemctl --user daemon-reload/,
      );
      expect(readFileSync(unit(), "utf8")).toContain("/old/node");
    });
  });

  describe("on Windows", () => {
    const entry = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v B4Work";
    const node = "C:\\Program Files\\nodejs\\node.exe";
    const command = "C:\\Users\\Alex\\.b4work\\app\\b4work.mjs";

    it("adds B4Work to what starts at login, and takes that back", () => {
      const background = backgroundOn("win32", { node, command });
      failing = ["reg query"];
      const undo = background.register();
      undo();
      expect(commands).toEqual([
        `reg query ${entry}`,
        `reg add ${entry} /t REG_SZ /d "${node}" "${command}" start --no-wait /f`,
        `reg delete ${entry} /f`,
      ]);
    });

    it("leaves the entry of the version before, which has the same command", () => {
      backgroundOn("win32", { node, command }).register()();
      expect(commands.some((line) => line.startsWith("reg delete"))).toBe(false);
    });

    it("saves and restores a changed prior Windows Run entry on rollback", () => {
      const oldValue = `"C:\\Program Files\\nodejs-old\\node.exe" "${command}" start --no-wait`;
      answer = `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n    B4Work    REG_SZ    ${oldValue}\r\n`;
      const undo = backgroundOn("win32", { node, command }).register();
      commands = [];
      undo();
      expect(commands).toEqual([`reg add ${entry} /t REG_SZ /d ${oldValue} /f`]);
    });
  });

  it("strips ambient B4WORK_* connection overrides from launch env unless explicitly provided", () => {
    const base = {
      PATH: "/usr/bin",
      HOME: "/home/alex",
      B4WORK_PORT: "9999",
      B4WORK_HOST: "0.0.0.0",
      B4WORK_TOKEN: "ambient-secret-token",
      B4WORK_URL: "http://127.0.0.1:9999",
      B4WORK_DB_PATH: "/tmp/ambient.sqlite",
    };
    const cleaned = buildLaunchEnv(base);
    expect(cleaned).toEqual({ PATH: "/usr/bin", HOME: "/home/alex" });

    const withExplicit = buildLaunchEnv(base, { B4WORK_DB_PATH: "/tmp/custom.sqlite" });
    expect(withExplicit).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/alex",
      B4WORK_DB_PATH: "/tmp/custom.sqlite",
    });
  });
});
