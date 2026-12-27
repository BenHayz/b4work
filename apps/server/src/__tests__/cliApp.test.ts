import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stopDaemon } from "../daemonDiscovery.ts";

const CLI = resolve(import.meta.dirname, "../cli.ts");

// Always with a database of its own, so the app installed on this computer is left alone
describe("starting and stopping B4Work with a command", () => {
  let folder: string;
  let dbPath: string;
  let port: number;

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), "b4work-app-"));
    dbPath = join(folder, "data", "state.sqlite");
    const server = createServer().listen(0, "127.0.0.1");
    await new Promise((done) => server.once("listening", done));
    ({ port } = server.address() as { port: number });
    await new Promise((done) => server.close(done));
  });
  afterEach(async () => {
    await stopDaemon(dbPath);
    rmSync(folder, { recursive: true, force: true });
  });

  function b4work(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const env = {
      ...process.env,
      B4WORK_DB_PATH: dbPath,
      B4WORK_PORT: String(port),
      B4WORK_TOKEN: "",
    };
    return new Promise((done) => {
      execFile(process.execPath, [CLI, ...args], { env }, (err, stdout, stderr) =>
        done({ code: err ? Number(err.code) : 0, stdout, stderr }),
      );
    });
  }
  const pid = () => JSON.parse(readFileSync(`${dbPath}.pid`, "utf8")).pid as number;

  it("runs in the background until it's stopped", async () => {
    const url = `http://127.0.0.1:${port}`;
    expect((await b4work("start")).stdout).toBe(`B4Work is running at ${url}\n`);
    expect((await b4work("start")).stdout).toBe(`B4Work is already running at ${url}\n`);
    expect((await b4work("serve")).stderr).toBe(`B4Work is already running at ${url}\n`);

    const status = await b4work("status");
    expect(status.code).toBe(0);
    expect(status.stdout).toMatch(/^B4Work [\d.]+ is running at http/);
    expect(status.stdout).toContain(`Data:    ${dbPath}`);
    expect(JSON.parse((await b4work("status", "--json")).stdout)).toMatchObject({
      online: true,
      baseUrl: url,
      backupsCount: 1,
    });

    // More than once, because Windows only sometimes keeps the port of what has stopped
    for (let i = 0; i < 3; i += 1) {
      const before = pid();
      expect(await b4work("restart")).toEqual({
        code: 0,
        stdout: `B4Work is running at ${url}\n`,
        stderr: "",
      });
      expect(pid()).not.toBe(before);
    }

    expect((await b4work("stop")).stdout).toBe("B4Work has stopped.\n");
    expect(existsSync(`${dbPath}.pid`)).toBe(false);
    expect((await b4work("stop")).stdout).toBe("B4Work is not running.\n");

    const hint = "B4Work is not running. Start it with: b4work start";
    const stopped = await b4work("status");
    expect(stopped).toMatchObject({ code: 1, stdout: expect.stringContaining(hint) });
    expect(await b4work("open")).toMatchObject({ code: 1, stderr: expect.stringContaining(hint) });
  });

  it("says at once why it doesn't start", async () => {
    const other = createServer().listen(port, "127.0.0.1");
    await new Promise((done) => other.once("listening", done));
    const { code, stderr } = await b4work("start");
    other.close();
    expect(code).toBe(1);
    expect(stderr).toContain(`Port ${port} is in use by another program.`);

    mkdirSync(join(folder, "data"));
    writeFileSync(dbPath, "This is not a database, and SQLite notices that right away.".repeat(20));
    const broken = await b4work("start");
    expect(broken.code).toBe(1);
    expect(broken.stderr).toMatch(
      /B4Work did not start\. From its log, .*Your B4Work database is damaged/s,
    );
    expect(broken.stderr).toContain("b4work doctor");
    expect(broken.stderr).toContain("b4work backup restore");
    expect(broken.stderr).not.toMatch(/^\s+at\s+/m);
  });

  it.skipIf(process.platform === "win32")("keeps the data private", async () => {
    await b4work("start");
    expect(statSync(join(folder, "data")).mode & 0o777).toBe(0o700);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
  });

  it("doesn't install the source code", async () => {
    const { code, stderr } = await b4work("install");
    expect({ code, stderr }).toEqual({
      code: 1,
      stderr: expect.stringContaining("pnpm install:app"),
    });
    expect((await b4work("uninstall")).stdout).toBe("B4Work is not installed.\n");
  });
});
