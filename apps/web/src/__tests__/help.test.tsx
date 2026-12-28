import { QUICK_CAPTURE_SYNTAX } from "@b4work/contracts/quickParse";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HELP_TOPICS } from "../help/sections.ts";
import { api } from "../lib/api.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { resetShortcutStateForTests } from "../lib/shortcutState.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { AgentConnections } from "../modules/agents/AgentConnections.tsx";
import { createAppRouter } from "../router.tsx";
import { show } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";

describe("in-app offline Help guide and agent privacy note (#13)", () => {
  let server: RealServer;

  beforeEach(async () => {
    server = await startServer();
    await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
    vi.stubGlobal(
      "EventSource",
      class {
        addEventListener() {}
        removeEventListener() {}
        close() {}
      },
    );
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await server.stop();
    resetItemMutationStateForTests();
    resetShortcutStateForTests();
  });

  function open(address: string) {
    window.history.replaceState(null, "", address);
    const client = createQueryClient();
    client.setDefaultOptions({ queries: { retry: false } });
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <RouterProvider router={createAppRouter()} />
        </ToastProvider>
      </QueryClientProvider>,
    );
  }

  it("opens Help from the sidebar, redirects /help to the first topic, and navigates between topics offline", async () => {
    open("/today");
    const helpLink = await screen.findByRole("link", { name: "Help" });
    expect(helpLink.getAttribute("href")).toBe("/help");

    fireEvent.click(helpLink);
    await screen.findByRole("heading", { name: "Help", level: 1 });
    await waitFor(() => expect(window.location.pathname).toBe("/help/the-words"));

    const topicsNav = screen.getByRole("navigation", { name: "Help topics" });
    for (const topic of HELP_TOPICS) {
      expect(within(topicsNav).getByRole("link", { name: topic.label })).toBeTruthy();
    }
    expect(
      within(topicsNav).getByRole("link", { name: "The words" }).getAttribute("aria-current"),
    ).toBe("page");

    // Navigate to "What you can type" and verify the shared quick-capture syntax renders offline
    fireEvent.click(within(topicsNav).getByRole("link", { name: "What you can type" }));
    await waitFor(() => expect(window.location.pathname).toBe("/help/typing-details"));
    const article = screen.getByRole("article");
    for (const entry of QUICK_CAPTURE_SYNTAX) {
      expect(article.textContent).toContain(entry.meaning);
    }

    // Navigate via the adjacent Next link to "Working with agents" and verify privacy guidance
    const adjacent = screen.getByRole("navigation", { name: "Adjacent guide pages" });
    fireEvent.click(within(adjacent).getByRole("link", { name: "Working with agents" }));
    await waitFor(() => expect(window.location.pathname).toBe("/help/working-with-agents"));
    await waitFor(() =>
      expect(screen.getByRole("article").textContent).toContain(
        "What a connected agent reads goes to the company behind that agent.",
      ),
    );

    // Clicking an internal cross-topic .md link inside an article routes cleanly in-app
    fireEvent.click(within(topicsNav).getByRole("link", { name: "A day with B4Work" }));
    await waitFor(() => expect(window.location.pathname).toBe("/help/a-day-with-b4work"));
    await screen.findByRole("heading", { name: "A day with B4Work" });
    const inlineLink = within(screen.getByRole("article")).getByRole("link", {
      name: "What you can type",
    });
    fireEvent.click(inlineLink);
    await waitFor(() => expect(window.location.pathname).toBe("/help/typing-details"));
    await screen.findByRole("heading", { name: "What you can type" });
  });

  it("reaches Help from ⌘K search and the G then G shortcut", async () => {
    open("/today");
    await screen.findByRole("heading", { name: /^Today/ });

    // G then G navigates to /help -> /help/the-words
    fireEvent.keyDown(document.body, { key: "g" });
    fireEvent.keyDown(document.body, { key: "g" });
    await waitFor(() => expect(window.location.pathname).toBe("/help/the-words"));

    // ⌘K / Ctrl+K finds Help topics by keyword
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    const searchBox = await screen.findByRole("combobox");
    fireEvent.change(searchBox, { target: { value: "help data" } });
    const dataOption = await screen.findByRole("option", { name: /Your data/ });
    fireEvent.click(dataOption);
    await waitFor(() => expect(window.location.pathname).toBe("/help/your-data"));
    await waitFor(() =>
      expect(screen.getByRole("article").textContent).toContain("Never sync ~/.b4work itself"),
    );
  });

  it("shows the plain privacy note next to Connect in AgentConnections", async () => {
    vi.spyOn(api, "getAgentConnections").mockResolvedValue({
      agents: [{ id: "cursor", name: "Cursor", isInstalled: true, status: "none" }],
      server: { command: "/usr/local/bin/node", args: ["/Users/alex/.b4work/app", "mcp"] },
    });

    show(<AgentConnections />);
    await screen.findByRole("button", { name: "Connect Cursor" });
    expect(
      screen.getByText("What a connected agent reads goes to the company behind that agent."),
    ).toBeTruthy();

    // Hidden in disconnect-only mode (when Agents module is disabled)
    cleanup();
    vi.spyOn(api, "getAgentConnections").mockResolvedValue({
      agents: [{ id: "cursor", name: "Cursor", isInstalled: true, status: "connected" }],
      server: { command: "/usr/local/bin/node", args: ["/Users/alex/.b4work/app", "mcp"] },
    });
    show(<AgentConnections disconnectOnly />);
    await screen.findByRole("button", { name: "Disconnect Cursor" });
    expect(
      screen.queryByText("What a connected agent reads goes to the company behind that agent."),
    ).toBeNull();
  });
});
