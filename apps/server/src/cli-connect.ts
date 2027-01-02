import {
  type AgentConnection,
  type AgentServer,
  stripTerminalControlChars,
} from "@b4work/contracts";
import { B4WorkError, isB4WorkError } from "@b4work/core";
import type { AgentConnector } from "./agentConnections.ts";

const STATUS: Record<AgentConnection["status"], string> = {
  connected: "connected",
  outdated: "connected to an older B4Work",
  other: "connected to another B4Work",
  none: "not connected",
};

/** `b4work connect` and `b4work disconnect`. Without a name, it shows what there is. */
export async function runConnectCommand(
  connector: AgentConnector,
  options: { name?: string; disconnect?: boolean; replace?: boolean; json?: boolean },
  say: (text: string) => void = console.log,
): Promise<void> {
  const print = (text: string) => say(stripTerminalControlChars(text));
  const { name, disconnect = false, replace = false, json = false } = options;
  if (!name) {
    const agents = connector.list();
    if (json) return say(JSON.stringify({ agents, server: connector.server }, null, 2));
    return print(describe(agents, connector.server));
  }

  let agent: AgentConnection;
  try {
    agent = await (disconnect
      ? connector.disconnect(name, { replace })
      : connector.connect(name, { replace }));
  } catch (err) {
    if (isB4WorkError(err) && err.code === "CONFLICT" && !replace && err.details?.otherDataDir) {
      throw new B4WorkError(
        "CONFLICT",
        `${err.message} Run again with --replace to ${disconnect ? "disconnect" : "use this B4Work"} anyway.`,
        err.details,
      );
    }
    throw err;
  }
  if (json) return say(JSON.stringify({ agent }, null, 2));
  print(
    disconnect
      ? `Disconnected: ${agent.name}. After a restart, B4Work won't be available there anymore.`
      : `Connected: ${agent.name}. After a restart, ask for example: What needs me in B4Work? You can also pick ready-made commands (Daily briefing, Sort Intake, Plan a cycle, Weekly review, Work on an item) or attach a Space, item, or page to a chat.`,
  );
}

function statusText({ status, otherDataDir }: AgentConnection): string {
  return status === "other" && otherDataDir
    ? `${STATUS[status]} (${otherDataDir})`
    : STATUS[status];
}

function describe(agents: AgentConnection[], server: AgentServer): string {
  const installed = agents.filter((agent) => agent.isInstalled || agent.status !== "none");
  const others = agents.filter((agent) => !installed.includes(agent)).map((agent) => agent.name);
  const width = (key: "id" | "name") => Math.max(...installed.map((agent) => agent[key].length));
  const rows = installed.map(
    (agent) =>
      `  ${agent.id.padEnd(width("id"))}   ${agent.name.padEnd(width("name"))}   ${statusText(agent)}`,
  );
  const next = installed.find((agent) => agent.status === "none" || agent.status === "outdated");
  const command = next
    ? `connect ${next.id}`
    : installed[0]?.status === "other"
      ? `connect ${installed[0].id} --replace`
      : `disconnect ${installed[0]?.id}`;
  return [
    rows.length > 0 ? `Agents on this computer\n${rows.join("\n")}` : "No agents found here.",
    rows.length > 0 && `Use the short name to change one, as in: b4work ${command}`,
    others.length > 0 && `B4Work also knows ${others.join(", ")}.`,
    "Connected agents include ready-made commands: Daily briefing, Sort Intake, Plan a cycle, Weekly review, Work on an item, and Set up B4Work.",
    `For any other agent, add this to its MCP servers:\n\n${JSON.stringify({ mcpServers: { b4work: server } }, null, 2)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
