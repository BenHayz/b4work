import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildWindowsCmdArgs,
  findProgram,
  programName,
  resolveWindowsNodeShim,
  runProgram,
  startProgram,
} from "../programs.ts";

const isWindows = process.platform === "win32";

describe("programs", () => {
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "b4work programs-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  /** A program as npm installs them, which prints its arguments. */
  function addHelper(): string {
    const script = join(folder, "print.js");
    writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)))");
    const path = join(folder, isWindows ? "helper.cmd" : "helper");
    writeFileSync(
      path,
      isWindows
        ? `@"${process.execPath}" "${script}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    );
    chmodSync(path, 0o755);
    return path;
  }

  it("are found the way a terminal finds them", () => {
    const helper = addHelper();
    expect(findProgram("helper", ["/nowhere", "", folder])).toBe(helper);
    expect(findProgram(join(folder, "helper"), [])).toBe(helper);
    expect(findProgram("helper", ["/nowhere"])).toBeNull();
    expect(programName(helper)).toBe("helper");
    expect(programName("/opt/python3.12")).toBe("python3.12");
  });

  it("aren't mixed up with other files", () => {
    mkdirSync(join(folder, "tools"));
    writeFileSync(join(folder, "notes"), "Not a program");
    expect(findProgram("tools", [folder])).toBeNull();
    expect(findProgram("notes", [folder])).toBeNull();
  });

  it("get their arguments as they are", async () => {
    const args = ["two words", "--key=1", "this & that | more > less", "it's", "", "C:\\a b\\"];
    const program = startProgram(addHelper(), args, { stdio: ["ignore", "pipe", "inherit"] });
    expect(JSON.parse(await text(program.stdout ?? process.stdin))).toEqual(args);
  });

  it("get what they read, and tell what they answer apart from errors", async () => {
    const run = (script: string, options: Parameters<typeof runProgram>[2] = {}) =>
      runProgram(process.execPath, ["-e", script], options);
    const echo = "process.stdin.pipe(process.stdout); console.error('A warning')";
    expect(await run(echo, { input: 'one\ntwo "three" %PATH%' })).toMatchObject({
      ok: true,
      exitCode: 0,
      output: expect.stringContaining("A warning"),
      answer: 'one\ntwo "three" %PATH%',
    });
    expect(await run("console.error('No'); process.exit(3)", { input: "ignored" })).toEqual({
      ok: false,
      exitCode: 3,
      wasStopped: false,
      timedOut: false,
      output: "No",
      answer: "",
    });
    expect(await runProgram(join(folder, "nothing"), [])).toMatchObject({
      ok: false,
      exitCode: null,
      wasStopped: false,
      output: expect.stringContaining("ENOENT"),
    });
  });

  it("are stopped when they take too long, along with the wait for what they started", async () => {
    const script = (end: string) => `
      const { spawn } = require("node:child_process");
      const wait = ["-e", "setTimeout(() => {}, 5000)"];
      spawn(process.execPath, wait, { stdio: ["ignore", "inherit", "inherit"] }).unref();
      console.log("Began");
      ${end}`;
    const run = (end: string) =>
      runProgram(process.execPath, ["-e", script(end)], { timeout: 1500 });
    const startedAt = Date.now();
    const [stopped, done] = await Promise.all([run("setInterval(() => {}, 1000)"), run("")]);
    expect(Date.now() - startedAt).toBeLessThan(4000);
    expect(stopped).toEqual({
      ok: false,
      exitCode: null,
      wasStopped: true,
      timedOut: true,
      output: "Began\nIt didn't answer within 1.5 seconds.",
      answer: "Began\n",
    });
    expect(done).toMatchObject({
      ok: true,
      exitCode: 0,
      wasStopped: false,
      timedOut: false,
      output: "Began",
    });
  });

  it("resolves standard npm/pnpm/direct Node .cmd shims to avoid cmd.exe and rejects custom batch scripts", () => {
    const cliDir = join(folder, "node_modules", "demo", "bin");
    mkdirSync(cliDir, { recursive: true });
    const cliScript = join(cliDir, "cli.js");
    writeFileSync(cliScript, "console.log('ok');\n");

    // 1. Modern npm cmd-shim
    const npmShim = join(folder, "demo-npm.cmd");
    writeFileSync(
      npmShim,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        "",
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        "",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\demo\\bin\\cli.js" %*',
        "",
      ].join("\r\n"),
    );
    expect(resolveWindowsNodeShim(npmShim)).toEqual({
      command: expect.any(String),
      args: [cliScript],
    });

    // 2. pnpm cmd-shim
    const pnpmShim = join(folder, "demo-pnpm.cmd");
    writeFileSync(
      pnpmShim,
      [
        "@SETLOCAL",
        '@IF EXIST "%~dp0\\node.exe" (',
        '  @SET "_prog=%~dp0\\node.exe"',
        ") ELSE (",
        '  @SET "_prog=node"',
        "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        '@endLocal & "%_prog%"  "%~dp0\\node_modules\\demo\\bin\\cli.js" %*',
        "",
      ].join("\r\n"),
    );
    expect(resolveWindowsNodeShim(pnpmShim)).toEqual({
      command: expect.any(String),
      args: [cliScript],
    });

    // 3. Legacy npm cmd-shim
    const legacyShim = join(folder, "demo-legacy.cmd");
    writeFileSync(
      legacyShim,
      [
        '@IF EXIST "%~dp0\\node.exe" (',
        '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\demo\\bin\\cli.js" %*',
        ") ELSE (",
        "  @SETLOCAL",
        "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
        '  node  "%~dp0\\node_modules\\demo\\bin\\cli.js" %*',
        ")",
        "",
      ].join("\r\n"),
    );
    expect(resolveWindowsNodeShim(legacyShim)).toEqual({
      command: expect.any(String),
      args: [cliScript],
    });

    // 4. Direct single-line Node wrapper
    const directShim = join(folder, "demo-direct.cmd");
    writeFileSync(directShim, `@"${process.execPath}" "${cliScript}" %*\r\n`);
    expect(resolveWindowsNodeShim(directShim)).toEqual({
      command: process.execPath,
      args: [cliScript],
    });

    // 5. Custom .cmd with extra commands or custom env vars MUST NOT bypass cmd.exe
    const customEnvShim = join(folder, "demo-custom-env.cmd");
    writeFileSync(
      customEnvShim,
      `@SETLOCAL\r\n@SET NODE_PATH=%~dp0\\extra\r\n@endLocal & "%_prog%" "%~dp0\\node_modules\\demo\\bin\\cli.js" %*\r\n`,
    );
    expect(resolveWindowsNodeShim(customEnvShim)).toBeNull();

    const plainBatch = join(folder, "plain.bat");
    writeFileSync(plainBatch, "@echo off\r\necho %*\r\n");
    expect(resolveWindowsNodeShim(plainBatch)).toBeNull();

    const missingTarget = join(folder, "missing.cmd");
    writeFileSync(missingTarget, `@"${process.execPath}" "${join(folder, "nope.js")}" %*\r\n`);
    expect(resolveWindowsNodeShim(missingTarget)).toBeNull();
  });

  it("rejects all Windows cmd.exe metacharacters when building .bat/.cmd invocations", () => {
    const bat = "C:\\tools\\helper.bat";
    expect(buildWindowsCmdArgs(bat, ["--title", "Fix the gate", "C:\\a b\\"])).toEqual([
      "/d",
      "/s",
      "/c",
      '""C:\\tools\\helper.bat" "--title" "Fix the gate" "C:\\a b\\\\""',
    ]);
    for (const unsafe of [
      "%PATH%",
      'say "hi"',
      "one\ntwo",
      "one\rtwo",
      "hello\0world",
      "!COMSPEC!",
      "a & calc",
      "a | calc",
      "a < in.txt",
      "a > out.txt",
      "a ^ b",
      "a (b)",
      "a ) b",
    ]) {
      expect(() => buildWindowsCmdArgs(bat, [unsafe]), unsafe).toThrow(
        /^Windows can't pass this on/,
      );
    }
  });

  it.skipIf(!isWindows)(
    "don't get what the shell of Windows would change for non-Node .bat scripts",
    () => {
      const plainBat = join(folder, "plain.bat");
      writeFileSync(plainBat, "@echo off\r\necho %*\r\n");
      for (const arg of [
        "%PATH%",
        'say "hi"',
        "one\ntwo",
        "!PATH!",
        "a&b",
        "a|b",
        "a<b",
        "a>b",
        "a^b",
        "a(b)",
        "a)b",
      ]) {
        expect(() => startProgram(plainBat, [arg], {})).toThrow(/^Windows can't pass this on/);
      }
    },
  );
});
