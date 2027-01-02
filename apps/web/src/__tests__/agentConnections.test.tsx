import type { AgentConnection } from "@b4work/contracts";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { AgentConnections } from "../modules/agents/AgentConnections.tsx";
import { show } from "./fixtures.tsx";

const server = { command: "/usr/local/bin/node", args: ["/Users/alex/.b4work/app", "mcp"] };

describe("connecting agents", () => {
  let agents: AgentConnection[];

  beforeEach(() => {
    agents = [
      { id: "claude-code", name: "Claude Code", isInstalled: true, status: "connected" },
      { id: "codex", name: "Codex and ChatGPT", isInstalled: true, status: "outdated" },
      { id: "cursor", name: "Cursor", isInstalled: true, status: "none" },
      { id: "gemini", name: "Gemini CLI", isInstalled: false, status: "none" },
      { id: "antigravity", name: "Antigravity", isInstalled: false, status: "none" },
    ];
    const change = (id: string, status: AgentConnection["status"]) => {
      agents = agents.map((agent) => (agent.id === id ? { ...agent, status } : agent));
      return { agent: agents.find((agent) => agent.id === id) as AgentConnection };
    };
    vi.spyOn(api, "getAgentConnections").mockImplementation(async () => ({ agents, server }));
    vi.spyOn(api, "connectAgent").mockImplementation(async (id) => change(id, "connected"));
    vi.spyOn(api, "disconnectAgent").mockImplementation(async (id) => change(id, "none"));
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const row = (name: string) => within(screen.getByText(name).closest("li") as HTMLElement);

  it("lists the agents on this computer", async () => {
    show(<AgentConnections />);
    await screen.findByText("Claude Code");
    expect(row("Claude Code").getByText("Connected")).toBeTruthy();
    expect(row("Codex and ChatGPT").getByText("Connected to an older B4Work.")).toBeTruthy();
    expect(row("Cursor").getAllByRole("button")).toHaveLength(1);
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("asks before replacing or disconnecting an agent that works with another B4Work", async () => {
    agents = [
      {
        id: "cursor",
        name: "Cursor",
        isInstalled: true,
        status: "other",
        otherDataDir: "/Users/alex/.b4work",
      },
    ];
    show(<AgentConnections />);
    await screen.findByText("Connected to another B4Work (in /Users/alex/.b4work).");

    // Clicking Connect does NOT fire API immediately; it asks first
    fireEvent.click(screen.getByRole("button", { name: "Connect Cursor" }));
    expect(api.connectAgent).not.toHaveBeenCalled();
    expect(
      screen.getByText(
        "Cursor: connected to the B4Work in /Users/alex/.b4work. Use this one instead?",
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(api.connectAgent).not.toHaveBeenCalled();

    // Confirming Connect passes replace: true
    fireEvent.click(screen.getByRole("button", { name: "Connect Cursor" }));
    fireEvent.click(screen.getByRole("button", { name: "Use this B4Work" }));
    await screen.findByText(/^After restarting Cursor, /);
    expect(api.connectAgent).toHaveBeenCalledWith("cursor", { replace: true });

    // Clicking Disconnect on "other" also asks first, then passes replace: true on confirmation
    agents = [
      {
        id: "cursor",
        name: "Cursor",
        isInstalled: true,
        status: "other",
        otherDataDir: "/Users/alex/.b4work",
      },
    ];
    cleanup();
    show(<AgentConnections />);
    await screen.findByText("Connected to another B4Work (in /Users/alex/.b4work).");
    fireEvent.click(screen.getByRole("button", { name: "Disconnect Cursor" }));
    expect(api.disconnectAgent).not.toHaveBeenCalled();
    expect(
      screen.getByText(
        "Cursor: connected to the B4Work in /Users/alex/.b4work. Disconnect anyway?",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect anyway" }));
    await screen.findByText("After restarting Cursor, B4Work won't be available there anymore.");
    expect(api.disconnectAgent).toHaveBeenCalledWith("cursor", { replace: true });
  });

  it("connects agents, and takes that back", async () => {
    show(<AgentConnections />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect Cursor" }));
    await screen.findByText(
      "After restarting Cursor, ask for example: What needs me in B4Work? You can also pick a ready-made command such as Daily briefing or Weekly review.",
    );
    fireEvent.click(await screen.findByRole("button", { name: "Connect Codex and ChatGPT" }));
    await screen.findByText(
      "After restarting Codex and ChatGPT, ask for example: What needs me in B4Work? You can also pick a ready-made command such as Daily briefing or Weekly review.",
    );
    // Both have to be restarted
    expect(row("Cursor").getByText(/^After restarting Cursor, /)).toBeTruthy();

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect Cursor" }));
    await screen.findByText("After restarting Cursor, B4Work won't be available there anymore.");
    await screen.findByRole("button", { name: "Connect Cursor" });
  });

  it("says why it couldn't connect an agent", async () => {
    const reason = "B4Work left the settings of Cursor as they were, because it isn't valid JSON.";
    vi.mocked(api.connectAgent).mockRejectedValueOnce(new Error(reason));
    show(<AgentConnections />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect Cursor" }));
    expect((await screen.findByRole("alert")).textContent).toBe(reason);
    fireEvent.click(await screen.findByRole("button", { name: "Connect Cursor" }));
    await screen.findByText(/^After restarting Cursor, /);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("explains how to connect any other agent", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    show(<AgentConnections />);
    fireEvent.click(await screen.findByText("Connect another agent"));
    screen.getByText(/^For Gemini CLI or Antigravity there will be a button above, /);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await screen.findByText("Copied the settings");
    expect(JSON.parse(writeText.mock.calls[0]?.[0] ?? "")).toEqual({
      mcpServers: { b4work: server },
    });
    vi.unstubAllGlobals();
  });

  it("says which agents it looks for when there are none", async () => {
    agents = agents.slice(3);
    show(<AgentConnections />);
    await screen.findByText(
      "B4Work didn't find an agent on this computer. It looks for Gemini CLI and Antigravity.",
    );
  });

  it("mentions ready-made commands when connecting an agent, and omits them when disconnectOnly", async () => {
    show(<AgentConnections />);
    await screen.findByText(
      /Daily briefing, Sort Intake, Plan a cycle, Weekly review, Work on an item/,
    );

    cleanup();
    show(<AgentConnections disconnectOnly />);
    await screen.findByText("Claude Code");
    expect(screen.queryByText(/ready-made commands/i)).toBeNull();
  });
});
