import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { B4WorkCore } from "@b4work/core";
import { serve } from "@hono/node-server";
import { createApp } from "../app.ts";
import type { CliConnectionArgs } from "../cliApi.ts";

const TOKEN = "cli-test-token";

/** A data file of its own to run commands on, with B4Work running or not. */
export async function openCliWorkspace({ isRunning }: { isRunning: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "b4work-cli-"));
  const dbPath = join(dir, "state.sqlite");
  const core = new B4WorkCore(dbPath);
  let connection: CliConnectionArgs = { dbPath, explicitDbFlag: true };
  let server: ReturnType<typeof serve> | undefined;
  if (isRunning) {
    const app = createApp(core, { authToken: TOKEN });
    const started = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => started.once("listening", resolve));
    const { port } = started.address() as AddressInfo;
    const envUrl = `http://127.0.0.1:${port}`;
    connection = { dbPath, explicitHttpTarget: true, envUrl, envToken: TOKEN };
    server = started;
  }

  return {
    core,
    /** Runs a command, and gives what it prints. */
    async run<Args extends CliConnectionArgs>(
      command: (args: Args) => Promise<number>,
      args: Omit<Args, keyof CliConnectionArgs>,
    ) {
      let out = "";
      const print = (text: string) => {
        out += text;
      };
      const io = { stdout: print, stderr: print };
      const code = await command({ ...connection, ...args, io } as Args);
      return { code, out };
    },
    async close() {
      await new Promise((resolve) => (server ? server.close(resolve) : resolve(null)));
      core.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
