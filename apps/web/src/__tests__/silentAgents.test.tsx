import {
  formatSilentSince,
  readAgentSilentLeftAt,
  readAgentSilentSince,
  readAgentStartedAt,
} from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { getLocalDateKey } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { AgentWork } from "../modules/agents/AgentWork.tsx";
import { WeeklyReviewPage } from "../modules/review/WeeklyReviewPage.tsx";
import TodayView from "../modules/today/TodayView.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

function AgentsScreen() {
  const todayKey = getLocalDateKey();
  const { data } = useQuery({
    queryKey: queryKeys.bootstrap(todayKey),
    queryFn: () => api.getBootstrap(todayKey),
  });
  return data ? <AgentWork bootstrap={data} onOpenItem={vi.fn()} /> : null;
}

function TodayScreen() {
  const todayKey = getLocalDateKey();
  const { data } = useQuery({
    queryKey: queryKeys.bootstrap(todayKey),
    queryFn: () => api.getBootstrap(todayKey),
  });
  const todayModule = data?.modules.find((m) => m.manifest.id === "today");
  return data && todayModule ? (
    <TodayView bootstrap={data} moduleState={todayModule} onOpenItem={vi.fn()} />
  ) : null;
}

function ReviewScreen() {
  const todayKey = getLocalDateKey();
  const { data } = useQuery({
    queryKey: queryKeys.bootstrap(todayKey),
    queryFn: () => api.getBootstrap(todayKey),
  });
  return data ? (
    <WeeklyReviewPage bootstrap={data} week="this" onChangeWeek={vi.fn()} onOpenItem={vi.fn()} />
  ) : null;
}

describe("silent agent rows, last sign, and weekly review (#91)", () => {
  let server: RealServer;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 25, 22, 25, 0) });
    server = await startServer();
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    await server.stop();
    resetItemMutationStateForTests();
    vi.useRealTimers();
  });

  it("shows since and last sign on active agent rows, and 'Not started yet' after 24h on unstarted copied-prompt handoffs", async () => {
    const { space } = await api.createSpace({ name: "Workshop", template: "project" });
    const { item: blades } = await api.createItem({
      spaceId: space.id,
      type: "task",
      title: "Sharpen the saw blades",
    });
    const { item: hinges } = await api.createItem({
      spaceId: space.id,
      type: "task",
      title: "Oil the hinges",
    });

    // Friday Dec 25 at 22:25: Claude Code starts blades; user hands off hinges without any agent starting
    await server.asAgent("claude-code", "POST", "/api/commands/agents.start_work", {
      itemId: blades.id,
    });
    await api.handoffItemToAgent(hinges.id, {
      instructions: "Use light machine oil",
      agentRef: "Claude Code",
    });

    // Monday Dec 28 at 10:15: Claude Code comments on blades 10 minutes before the user looks
    vi.setSystemTime(new Date(2026, 11, 28, 10, 5, 0));
    await server.asAgent("claude-code", "POST", "/api/commands/items.add_comment", {
      itemId: blades.id,
      body: "Two of four blades are done.",
    });

    // Monday Dec 28 at 10:15 (10 minutes after the comment, 3 days after Friday start)
    vi.setSystemTime(new Date(2026, 11, 28, 10, 15, 0));
    showAt("/agents", <AgentsScreen />);

    const withAgents = within(await screen.findByRole("region", { name: /^With agents/ }));
    expect(
      await withAgents.findByText("Claude Code · since Friday · last sign 10 minutes ago"),
    ).toBeTruthy();
    expect(withAgents.getByText(/Claude Code · Not started yet · /)).toBeTruthy();
  });

  it("shows silent agent items in Needs me with Take back, Hand off, and Leave it (with Undo)", async () => {
    const { space } = await api.createSpace({ name: "Workshop", template: "project" });
    const { item: blades } = await api.createItem({
      spaceId: space.id,
      type: "task",
      title: "Sharpen the saw blades",
    });

    const fridayIso = new Date().toISOString();
    await server.asAgent("claude-code", "POST", "/api/commands/agents.start_work", {
      itemId: blades.id,
    });

    // Advance 3 days to Monday Dec 28 at 10:15 and run the real silent-agent check
    vi.setSystemTime(new Date(2026, 11, 28, 10, 15, 0));
    expect(server.returnSilentAgentItems()).toBe(1);
    const silentNote = `Claude Code hasn't been heard of since ${formatSilentSince(fridayIso, new Date())}`;

    showAt("/agents", <AgentsScreen />);

    const needsMe = within(await screen.findByRole("region", { name: /^Needs me/ }));
    expect(await needsMe.findByText(silentNote)).toBeTruthy();
    expect(
      needsMe.getByRole("button", { name: 'Take back "Sharpen the saw blades"' }),
    ).toBeTruthy();
    expect(needsMe.getByRole("button", { name: 'Hand off "Sharpen the saw blades"' })).toBeTruthy();
    expect(
      needsMe.getByRole("button", { name: 'Leave it: "Sharpen the saw blades"' }),
    ).toBeTruthy();

    // Clicking "Hand off" opens HandOffDialog right from the row
    fireEvent.click(needsMe.getByRole("button", { name: 'Hand off "Sharpen the saw blades"' }));
    const dialog = await screen.findByRole("dialog", { name: "Hand off to an agent" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Clicking "Leave it" moves the item back to With agents immediately with Undo
    fireEvent.click(needsMe.getByRole("button", { name: 'Leave it: "Sharpen the saw blades"' }));
    const leftToast = await screen.findByText('Left "Sharpen the saw blades" with Claude Code');
    await waitFor(async () => {
      const saved = (await api.getItem(blades.id)).item;
      expect(saved.waitingOn).toBe("agent");
      expect(readAgentStartedAt(saved.meta)).toBe(fridayIso);
      expect(readAgentSilentSince(saved.meta)).toBeNull();
      expect(readAgentSilentLeftAt(saved.meta)).not.toBeNull();
    });

    // Undo on Leave it returns it to Needs me
    fireEvent.click(
      within(leftToast.parentElement as HTMLElement).getByRole("button", { name: "Undo" }),
    );
    await waitFor(async () => {
      const saved = (await api.getItem(blades.id)).item;
      expect(saved.waitingOn).toBe("me");
      expect(readAgentSilentSince(saved.meta)).toBe(fridayIso);
    });

    // Clicking "Take back" clears waitingOn & agentRef with Undo
    fireEvent.click(
      await within(screen.getByRole("region", { name: /^Needs me/ })).findByRole("button", {
        name: 'Take back "Sharpen the saw blades"',
      }),
    );
    const takeToast = await screen.findByText('Took back "Sharpen the saw blades"');
    await waitFor(async () => {
      const saved = (await api.getItem(blades.id)).item;
      expect(saved.waitingOn).toBeNull();
      expect(saved.agentRef).toBeNull();
      expect(readAgentStartedAt(saved.meta)).toBeNull();
    });

    fireEvent.click(
      within(takeToast.parentElement as HTMLElement).getByRole("button", { name: "Undo" }),
    );
    await waitFor(async () => {
      const saved = (await api.getItem(blades.id)).item;
      expect(saved.waitingOn).toBe("me");
      expect(saved.agentRef).toBe("claude-code");
      expect(readAgentSilentSince(saved.meta)).toBe(fridayIso);
    });

    // Also renders under Today -> Needs me with the same note and actions
    cleanup();
    showAt("/", <TodayScreen />);
    const todayNeedsMe = within(await screen.findByRole("region", { name: /^Needs me/ }));
    expect(await todayNeedsMe.findByText(silentNote)).toBeTruthy();
    expect(
      todayNeedsMe.getByRole("button", { name: 'Leave it: "Sharpen the saw blades"' }),
    ).toBeTruthy();
  });

  it("does not claim 'nothing is stuck' in Weekly review while a silent agent item exists", async () => {
    const { space } = await api.createSpace({ name: "Workshop", template: "project" });
    const { item: blades } = await api.createItem({
      spaceId: space.id,
      type: "task",
      title: "Sharpen the saw blades",
    });

    await server.asAgent("claude-code", "POST", "/api/commands/agents.start_work", {
      itemId: blades.id,
    });

    // Three days later (Monday Dec 28): Weekly review shows the silent agent item instead of "nothing is stuck"
    vi.setSystemTime(new Date(2026, 11, 28, 10, 15, 0));
    showAt("/review", <ReviewScreen />);

    await screen.findByRole("heading", { name: "Weekly review" });
    await waitFor(() => expect(screen.queryByText("Loading...")).toBeNull());
    expect(
      screen.queryByText(
        "None. Nobody waits for you, everything has its place, and nothing is stuck.",
      ),
    ).toBeNull();
    expect(screen.getByText("Sharpen the saw blades")).toBeTruthy();
    expect(screen.getByText(/Claude Code hasn't been heard of since /)).toBeTruthy();
  });
});
