import type { CreateItemInput, ModuleId } from "@b4work/contracts";
import { shiftDateKey } from "@b4work/contracts/date";
import { useQuery } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { SpaceView } from "../shell/SpaceView.tsx";
import { shownItems, TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

const YESTERDAY = shiftDateKey(TODAY, -1);
const FRIDAY = shiftDateKey(TODAY, 3);

let server: RealServer;
let spaceId: string;

beforeEach(async () => {
  server = await startServer();
  spaceId = (await api.createSpace({ name: "Website", template: "project" })).space.id;
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await server.stop();
  resetItemMutationStateForTests();
});

const addItem = async (title: string, input: Partial<CreateItemInput> = {}) =>
  (await api.createItem({ title, spaceId, ...input })).item;
const dueOn = (dateKey: string) => ({ dueAt: `${dateKey}T23:59:59.000Z` });
/** Makes an item and finishes it, as an agent when there is a name. */
const addDone = async (title: string, agent?: string) => {
  const { id } = await addItem(title);
  const patch = { completedAt: new Date().toISOString() };
  if (agent) {
    await server.asAgent(agent, "POST", "/api/commands/items.update", { id, ...patch });
  } else {
    await api.updateItem(id, patch);
  }
};
const ask = (itemId: string, question: string) =>
  server.asAgent("claude-code", "POST", "/api/commands/agents.ask_human", { itemId, question });
const switchOff = (id: ModuleId) => api.setModule(id, { spaceId, enabled: false });
const statusId = async (name: string) => {
  const { spaces } = await api.getBootstrap(TODAY);
  return spaces[0]?.statuses.find((status) => status.name === name)?.id;
};

/** The page of the Space, with what the server has right now. */
function Screen(props: { onOpenItem: (itemId: string) => void }) {
  const { data } = useQuery({
    queryKey: queryKeys.bootstrap(TODAY),
    queryFn: () => api.getBootstrap(TODAY),
  });
  const entry = data?.spaces.find(({ space }) => space.id === spaceId);
  return (
    data &&
    entry && (
      <SpaceView
        entry={entry}
        spaces={data.spaces}
        labels={data.labels}
        initialView="overview"
        onOpenItem={props.onOpenItem}
      />
    )
  );
}

async function open() {
  const onOpenItem = vi.fn();
  const shown = showAt("/s/website", <Screen onOpenItem={onOpenItem} />);
  await screen.findByRole("button", { name: "Overview", pressed: true });
  await waitFor(() => expect(screen.queryByText("Loading...")).toBeNull());
  return { ...shown, onOpenItem, sync: () => act(() => shown.client.invalidateQueries()) };
}

const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole("button", { name }));
const part = (name: string) => within(screen.getByRole("region", { name }));
const parts = () => screen.getAllByRole("heading", { level: 2 }).map((h2) => h2.textContent);
/** The numbers on top, such as "Todo 5". */
const numbers = () =>
  part("Items")
    .getAllByRole("listitem")
    .map(({ textContent }) => textContent);

describe("the overview of a Space", () => {
  it("has numbers that open exactly the items behind them", async () => {
    const text = await addItem("Write the text", dueOn(YESTERDAY));
    // Subtasks stay out of status counts and total open items, and count in attribute chips (overdue, etc.)
    await addItem("Write the headline", { parentId: text.id, ...dueOn(YESTERDAY) });
    const photos = await addItem("Choose photos", dueOn(FRIDAY));
    await addItem("Draw the logo", { blockedByIds: [photos.id] });
    await addItem("Compare hosts", { waitingOn: "agent" });
    await addItem("Get the contract", { waitingOn: "other" });
    await addItem("Tell everyone", { waitingOn: "date" });
    await addItem("Fix the menu", { statusId: await statusId("In Progress") });
    await addDone("Buy a name");
    await open();

    const TITLES: Record<string, string[]> = {
      "Todo 6": [
        "Choose photos",
        "Compare hosts",
        "Draw the logo",
        "Get the contract",
        "Tell everyone",
        "Write the text",
      ],
      "In Progress 1": ["Fix the menu"],
      "Done 1": ["Buy a name"],
      "Overdue 2": ["Write the headline", "Write the text"],
      "Due in the next 7 days 1": ["Choose photos"],
      "Blocked 1": ["Draw the logo"],
      "With agents 1": ["Compare hosts"],
      "Waiting on someone else 1": ["Get the contract"],
      "For later 1": ["Tell everyone"],
    };
    expect(numbers()).toEqual(Object.keys(TITLES));
    expect(part("Items").getByText("7 open items (with their subtasks):")).toBeTruthy();
    for (const [name, titles] of Object.entries(TITLES)) {
      fireEvent.click(part("Items").getByRole("button", { name }));
      await screen.findByRole("button", { name: "List", pressed: true });
      const byId = async () => (await api.listItems({ spaceId })).items;
      const titleById = new Map((await byId()).map((item) => [item.id, item.title]));
      await waitFor(() =>
        expect(
          shownItems()
            .map((id) => titleById.get(id ?? ""))
            .sort(),
        ).toEqual(titles),
      );
      await click("Overview");
      await screen.findByRole("region", { name: "Items" });
    }

    // What is open altogether
    fireEvent.click(button("Show all 7 open items"));
    await waitFor(() => expect(shownItems()).toHaveLength(7));
  });

  it("starts with what an agent asks, and takes the answer", async () => {
    const { id } = await addItem("Buy a name");
    await addItem("Choose photos");
    const { sync } = await open();
    expect(parts()).toEqual(["Items2", "Up next", "Lists", "Pages", "Instructions for agents"]);

    await ask(id, "Is .com fine?");
    await sync();
    const waiting = within(await screen.findByRole("region", { name: "Needs me" }));
    expect(parts().slice(0, 3)).toEqual(["Items2", "Needs me1", "Up next"]);
    waiting.getByText("Is .com fine?");
    waiting.getByText(/^Claude Code · /);
    expect(part("Up next").queryByText("Buy a name")).toBeNull();

    fireEvent.click(waiting.getByRole("button", { name: 'Reply to "Buy a name"' }));
    fireEvent.change(waiting.getByRole("textbox", { name: 'Reply to "Buy a name"' }), {
      target: { value: "Yes, take it." },
    });
    fireEvent.click(waiting.getByRole("button", { name: "Reply to the agent" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Needs me" })).toBeNull());
    await waitFor(() => expect(numbers()).toEqual(["Todo 2", "With agents 1"]));
  });

  it("says what is next, and what got done there", async () => {
    await addItem("Write the text", { priority: "high", ...dueOn(FRIDAY) });
    await addItem("Choose photos");
    const { onOpenItem } = await open();
    const next = () => part("Up next");
    const titles = () =>
      next()
        .getAllByRole("button", { name: /^Mark ".*" as complete$/ })
        .map((mark) => mark.getAttribute("aria-label")?.split('"')[1]);
    expect(titles()).toEqual(["Write the text", "Choose photos"]);
    expect(screen.queryByRole("region", { name: "In the last 7 days" })).toBeNull();

    fireEvent.click(next().getByRole("button", { name: 'Schedule "Choose photos" for today' }));
    // It comes first now, and has its day already
    await waitFor(() => expect(titles()).toEqual(["Write the text", "Choose photos"]));
    await waitFor(() =>
      expect(
        next().queryByRole("button", { name: 'Schedule "Choose photos" for today' }),
      ).toBeNull(),
    );

    fireEvent.click(next().getByRole("button", { name: 'Mark "Write the text" as complete' }));
    const done = within(await screen.findByRole("region", { name: "In the last 7 days" }));
    done.getByText("1 item done");
    fireEvent.click(done.getByRole("button", { name: "Write the text" }));
    expect(onOpenItem).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(titles()).toEqual(["Choose photos"]));

    fireEvent.click(next().getByRole("button", { name: 'Mark "Choose photos" as complete' }));
    await next().findByText("Everything is done.");
  });

  it("says when nothing can be started", async () => {
    await addItem("Get the contract", { waitingOn: "other" });
    await open();
    part("Up next").getByText("Nothing to start right now. All open items are blocked or waiting.");
  });

  it("says who did what in the last 7 days", async () => {
    for (const title of ["One", "Two", "Three", "Four"]) await addDone(title);
    await addDone("Five", "codex");
    await addDone("Six", "codex");
    await api.logManualFocus({ actualMinutes: 45, dateKey: YESTERDAY, label: "Sketches", spaceId });
    await open();
    const done = part("In the last 7 days");
    done.getByText("6 items done, 2 of them by agents · 45m of focus time");
    expect(done.getAllByText("Codex · Today").length).toBeGreaterThan(0);
    expect(done.getAllByRole("listitem")).toHaveLength(5);
    fireEvent.click(done.getByRole("button", { name: "Show all 6" }));
    expect(done.getAllByRole("listitem")).toHaveLength(6);
    expect(done.getAllByText("Codex · Today")).toHaveLength(2);
  });

  it("takes new items, says so, and can take them back", async () => {
    await open();
    part("Items").getByText("No items yet. Add the first one above.");
    fireEvent.change(screen.getByLabelText("Add item to Website"), {
      target: { value: "Choose photos !high" },
    });
    fireEvent.click(button("Add item"));
    await screen.findByText('Added "Choose photos"');
    await waitFor(() => expect(numbers()).toEqual(["Todo 1"]));
    fireEvent.click(button("Undo"));
    await screen.findByText("No items yet. Add the first one above.");
  });

  it("leads to cycles and pages", async () => {
    const { cycle } = await api.createCycle({
      spaceId,
      name: "Sprint 12",
      startDate: TODAY,
      endDate: "2027-01-03",
    });
    await addItem("Choose photos", { cycleId: cycle.id });
    const { page } = await api.createPage({ title: "Style guide", contentMd: "", spaceId });
    const { history } = await open();
    part("Cycles").getByText(/12 days left · 0 of 1 done$/);
    fireEvent.click(part("Cycles").getByRole("link", { name: "Sprint 12" }));
    await waitFor(() =>
      expect(history.location.href).toBe(`/s/website?view=cycles&cycle=${cycle.id}`),
    );
    fireEvent.click(part("Pages").getByRole("link", { name: /^Style guide/ }));
    await waitFor(() =>
      expect(history.location.href).toBe(`/s/website?view=pages&page=${page.id}`),
    );

    fireEvent.click(part("Pages").getByRole("button", { name: "New page" }));
    await waitFor(async () => {
      const { pages } = await api.listPages({ spaceId });
      const added = pages.find(({ title }) => title === "Untitled");
      expect(history.location.href).toBe(`/s/website?view=pages&page=${added?.id}`);
    });
  });

  it("shows active lists and projects on Overview, links to each, and lets a list turn into a project", async () => {
    const { project } = await api.createProject(spaceId, {
      name: "Website launch",
      targetDate: "2027-01-03",
    });
    await addItem("Choose photos", { projectId: project.id });
    const { history } = await open();
    const listsRegion = part("Lists");
    listsRegion.getByText("General");
    listsRegion.getByText("0 of 1 done");
    fireEvent.click(listsRegion.getByRole("link", { name: /^Website launch/ }));
    await waitFor(() => expect(history.location.href).toBe(`/s/website/p/${project.slug}`));
  });

  it("shows what agents are told, and leads to where it is written", async () => {
    const { sync } = await open();
    const instructions = () => part("Instructions for agents");
    const leadsTo = (name: string) =>
      instructions().getByRole("link", { name }).getAttribute("href");
    instructions().getByText(/^None yet\./);
    expect(leadsTo("Write some")).toBe("/s/website/settings/agents");

    await api.updateSpace(spaceId, { settings: { agentInstructions: "Keep the old addresses." } });
    await sync();
    await instructions().findByText("Keep the old addresses.");
    expect(leadsTo("Edit")).toBe("/s/website/settings/agents");
  });

  it("has nothing of what is switched off", async () => {
    await addItem("Choose photos");
    await api.setModule("habits", { spaceId, enabled: true });
    await api.createHabit({ title: "Read the news", spaceId, targetPerWeek: 7 });
    for (const id of ["board", "cycles", "habits", "pages", "agents"] as const) await switchOff(id);
    await open();
    expect(parts()).toEqual(["Items1", "Up next", "Lists"]);
    // Without a list, there is nothing the numbers could open
    expect(numbers()).toEqual(["Todo 1"]);
    expect(part("Items").queryByRole("button")).toBeNull();
    expect(screen.queryByRole("button", { name: "List" })).toBeNull();
  });

  it("says so when it can't be loaded, and tries again", async () => {
    server.answerInstead = (request) =>
      request.includes("/overview")
        ? new Response(JSON.stringify({ error: "The disk is full" }), { status: 500 })
        : undefined;
    await open();
    await screen.findByText("Could not load the overview.");
    server.answerInstead = null;
    fireEvent.click(button("Try again"));
    await screen.findByText("No items yet. Add the first one above.");
  });
});
