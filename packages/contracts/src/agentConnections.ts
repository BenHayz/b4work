/** An AI agent that B4Work knows how to connect to. */
export interface AgentConnection {
  id: string;
  name: string;
  /** Whether it's on the computer that B4Work runs on. */
  isInstalled: boolean;
  /**
   * `outdated` when it starts an older copy of this B4Work, or a Node that isn't there anymore.
   * `other` when it is connected to another B4Work (a different database or installed app).
   */
  status: "connected" | "outdated" | "other" | "none";
  /** Where the other B4Work keeps its data, when `status === "other"`. */
  otherDataDir?: string;
}

/** What an agent runs to work in B4Work over MCP. */
export interface AgentServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface AgentConnections {
  agents: AgentConnection[];
  /** For agents that B4Work doesn't know. */
  server: AgentServer;
}
