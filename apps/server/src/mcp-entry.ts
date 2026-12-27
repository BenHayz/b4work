import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { T3_THREAD_PREFIX } from "@b4work/contracts";
import { B4WorkCore, getFilesDir } from "@b4work/core";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { assertNotInstalledFromCheckout, InstalledTargetBlockedError } from "./checkoutGuard.ts";
import { DaemonConnectionError, findDaemon, probeDaemon, readPidFile } from "./daemonDiscovery.ts";
import { type AgentApi, connectToDaemon, openDataFile } from "./mcp/api.ts";
import { createMcpServer } from "./mcp/server.ts";
import { usualDbPath } from "./paths.ts";
import { loadOrCreateAgentToken, loadOrCreateDaemonToken } from "./security.ts";
import { getDefaultTimezoneSync } from "./timezone.ts";

const ADVICE =
  "Refusing to fall back to direct SQLite. Make sure B4WORK_DB_PATH points at the database that daemon uses (its agent.token sits beside it), or set B4WORK_AGENT_TOKEN / B4WORK_URL explicitly.";

/**
 * Checks an explicit `B4WORK_URL`. Returns null, meaning use the file directly, only when nothing
 * is listening there, no daemon owns the database, and the database already exists.
 */
async function connectToConfiguredUrl(
  url: string,
  dbPath: string,
  token: string,
): Promise<string | null> {
  const probe = await probeDaemon(url, token);
  if (probe.status === "ok") return url;
  const problem = `${probe.problem} (from B4WORK_URL)`;
  if (probe.status !== "unreachable") throw new DaemonConnectionError(`${problem}. ${ADVICE}`);

  const ownUrl = readPidFile(dbPath)?.url;
  if (ownUrl) {
    throw new DaemonConnectionError(
      `${problem}, but the daemon for ${dbPath} is running at ${ownUrl}. ${ADVICE}`,
    );
  }
  if (!existsSync(dbPath)) {
    throw new DaemonConnectionError(
      `${problem}, and ${dbPath} does not exist. Refusing to create a stray empty database.`,
    );
  }
  return null;
}

async function main(): Promise<void> {
  const dbPath = resolve(process.env.B4WORK_DB_PATH ?? usualDbPath());
  const configuredUrl = process.env.B4WORK_URL?.trim();
  assertNotInstalledFromCheckout({ dbPath, url: configuredUrl });

  // Prefer dedicated scoped agent token (`B4WORK_AGENT_TOKEN` / `agent.token`) so MCP agents
  // can never self-approve proposals or mutate admin routes; keep explicit `B4WORK_TOKEN` fallback for custom deployments.
  const { token } =
    process.env.B4WORK_AGENT_TOKEN || !process.env.B4WORK_TOKEN
      ? loadOrCreateAgentToken(dbPath, process.env.B4WORK_AGENT_TOKEN)
      : loadOrCreateDaemonToken(dbPath, process.env.B4WORK_TOKEN);

  let api: AgentApi;
  let coreToClose: B4WorkCore | null = null;

  const timezoneSync = getDefaultTimezoneSync();
  timezoneSync.syncIfDue();

  const daemonUrl = configuredUrl
    ? await connectToConfiguredUrl(configuredUrl, dbPath, token)
    : ((await findDaemon({ dbPath, token, advice: ADVICE }))?.url ?? null);
  if (daemonUrl) {
    api = connectToDaemon(daemonUrl, token, { timezoneSync });
    console.error(`[b4work-mcp] connected to live daemon at ${daemonUrl}`);
  } else {
    const core = new B4WorkCore(dbPath, { allowMigrate: false });
    coreToClose = core;
    api = await openDataFile(core, { timezoneSync });
    console.error(`[b4work-mcp] daemon offline; using direct SQLite at ${dbPath}`);
  }

  // T3 Code tells its agents which chat they are in
  const chatId = process.env.T3CODE_THREAD_ID?.trim();
  const server = await createMcpServer(api, {
    agentId: process.env.B4WORK_AGENT_ID?.trim() || undefined,
    threadId: chatId ? `${T3_THREAD_PREFIX}${chatId}` : undefined,
    filesDir: getFilesDir(dbPath),
    timezoneSync,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const cleanup = () => {
    coreToClose?.close();
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
}

main().catch((err) => {
  if (
    err instanceof DaemonConnectionError ||
    err instanceof InstalledTargetBlockedError ||
    (err instanceof Error && process.env.B4WORK_DEBUG !== "1")
  ) {
    console.error(`[b4work-mcp] ${err.message}`);
  } else {
    console.error("[b4work-mcp] fatal error:", err);
  }
  process.exit(1);
});
