import type { CreateItemInput, Cycle } from "@b4work/contracts";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { suggestCycle } from "../modules/cycles/nextCycle.ts";
import SpaceCyclesView from "../modules/cycles/SpaceCyclesView.tsx";
import TodayView from "../modules/today/TodayView.tsx";
import { TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

let server: RealServer;
let spaceId: string;

beforeEach(async () => {
  server = await startServer();
  spaceId = (await api.createSpace({ name: "Website", template: "project" })).space.id;
});

afterEach(async () => {
  cleanup();
  await server.stop();
  resetItemMutationStateForTests();
});

const addCycle = async (name: string, startDate: string, endDate: string, description = "") =>
  (await api.createCycle({ spaceId, name, startDate, endDate, description })).cycle;
const addItem = async (title: string, input: Partial<CreateItemInput> = {}) =>
  (await api.createItem({ title, spaceId, ...input })).item;
const addDone = async (title: string, cycleId: string) => {
  const { id } = await addItem(title, { cycleId });
  await api.updateItem(id, { completedAt: new Date().toISOString() });
};
/** Ended last Sunday, with one of its two items done. */
const addOverdue = async () => {
  const cycle = await addCycle("Sprint 11", "2026-12-07", "2026-12-20");
  await addDone("Buy a name", cycle.id);
  await addItem("Write the text", { cycleId: cycle.id });
  return cycle;
};
const addRunning = (name = "Sprint 12") => addCycle(name, "2026-12-21", "2027-01-03");

async function open(initialCycleId?: string) {
  const bootstrap = await api.getBootstrap(TODAY);
  const space = bootstrap.spaces.find((entry) => entry.space.id === spaceId);
  if (!space) throw new Error("There is no such Space");
  const onOpenItem = vi.fn();
  const shown = showAt(
    `/s/${space.space.slug}`,
    <SpaceCyclesView
      space={space}
      allSpaces={bootstrap.spaces}
      labels={bootstrap.labels}
      items={[]}
      subtaskCounts={{}}
      customFieldsEnabled={false}
      agentsEnabled
      initialCycleId={initialCycleId}
      onOpenItem={onOpenItem}
    />,
  );
  await screen.findByRole("button", { name: "New cycle" });
  await waitFor(() => expect(screen.queryByText("Loading...")).toBeNull());
  return { ...shown, onOpenItem };
}

const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole("button", { name }));
const pick = async (cycle: string, entry: string) => {
  await click(`Actions for "${cycle}"`);
  fireEvent.click(screen.getByRole("menuitem", { name: entry }));
};
const dialog = () => within(screen.getByRole("dialog"));
const field = (label: string) => dialog().getByLabelText<HTMLInputElement>(label);
const fill = (label: string, value: string) =>
  fireEvent.change(field(label), { target: { value } });
const submit = (name: string) => fireEvent.click(dialog().getByRole("button", { name }));
const isClosed = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
const choose = (label: RegExp) => fireEvent.click(dialog().getByRole("radio", { name: label }));
const isChosen = (label: RegExp) =>
  dialog().getByRole<HTMLInputElement>("radio", { name: label }).checked;

const text = (element: Element | null) => (element?.textContent ?? "").replaceAll(/\s/g, " ");
/** The page from top to bottom: its parts, and the cycles in them with what they say. */
const outline = () =>
  [...document.querySelectorAll("h2, summary, [aria-expanded] ~ p")]
    .filter((element) => !element.closest("dialog"))
    .map((element) => {
      const name = element.matches("p") && element.previousElementSibling;
      return name ? `${text(name)}: ${text(element)}` : text(element);
    });
const openCycle = () =>
  screen
    .getAllByRole("button", { expanded: true })
    .filter((element) => element.hasAttribute("aria-controls"))
    .map(({ textContent }) => textContent);
/** The titles in the open cycle, with a tick when they are done. */
const items = () =>
  [...document.querySelectorAll<HTMLElement>("[data-kb-item-id]")].map((row) => {
    const mark = within(row).getByRole("button", { name: /^Mark "/ });
    const [, title, state] =
      /^Mark "(.*)" as (.*)$/.exec(mark.getAttribute("aria-label") ?? "") ?? [];
    return state === "incomplete" ? `✓ ${title}` : title;
  });
const shows = (...titles: string[]) => waitFor(() => expect(items().sort()).toEqual(titles));

/** The state of every cycle and what is in it, as the server has it. */
async function saved() {
  const { cycles } = await api.listCycles(spaceId);
  return Object.fromEntries(
    await Promise.all(
      cycles.map(async ({ cycle: { id, name, status } }) => {
        const { items } = await api.listItems({ spaceId, cycleId: id });
        return [name, [status, ...items.map(({ title }) => title).sort()]] as const;
      }),
    ),
  );
}

describe("the cycles of a Space", () => {
  it("show what needs someone first, and how far each one is", async () => {
    await addOverdue();
    const running = await addRunning();
    await addItem("Choose photos", { cycleId: running.id });
    await addCycle("Sprint 13", "2027-01-04", "2027-01-17");
    await addCycle("Sprint 10", "2026-11-23", "2026-12-06");
    await open();
    expect(outline()).toEqual([
      "Time is up",
      "Sprint 11: Dec 7 – 20 · 1 of 2 done · 1 still open",
      "Now",
      "Sprint 12: Dec 21 – Jan 3 · 12 days left · 0 of 1 done",
      "Coming up",
      "Sprint 13: Jan 4 – 17, 2027 · starts in 13 days · no items yet",
      "Finished (1)",
      "Sprint 10: Nov 23 – Dec 6 · no items",
    ]);
  });

  it("say when one is behind", async () => {
    const slow = await addCycle("Slow", "2026-12-14", "2026-12-25");
    const good = await addCycle("Good", "2026-12-15", "2026-12-25");
    for (const { id } of [slow, good]) {
      await addItem("Something else", { cycleId: id });
      await addItem("Something", { cycleId: id });
    }
    await addDone("One", good.id);
    await addDone("Two", good.id);
    await open();
    expect(outline()).toEqual([
      "Now",
      "Slow: Dec 14 – 25 · 3 days left · 0 of 2 done · Behind",
      "Good: Dec 15 – 25 · 3 days left · 2 of 4 done",
    ]);
  });

  it("explain themselves when there are none", async () => {
    await open();
    screen.getByText(/^A cycle is a stretch of time/);
    screen.getByText(/^No cycles yet/);
  });

  it("can be loaded again when that failed", async () => {
    await addRunning();
    server.answerInstead = (request) =>
      request.endsWith("/cycles") ? Response.json({ error: "Busy" }, { status: 500 }) : undefined;
    await open();
    await screen.findByText("Could not load the cycles.");
    server.answerInstead = null;
    fireEvent.click(button("Try again"));
    await screen.findByText("Sprint 12");
  });

  it("open the one that runs now, and another one instead of it", async () => {
    await addOverdue();
    await addItem("Choose photos", { cycleId: (await addRunning()).id });
    await open();
    expect(openCycle()).toEqual(["Sprint 12"]);
    await shows("Choose photos");

    fireEvent.click(button("Sprint 11"));
    expect(openCycle()).toEqual(["Sprint 11"]);
    await shows("Write the text", "✓ Buy a name");
    // Nothing new goes into it any more
    expect(screen.queryByLabelText("Add item to Sprint 11")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add existing items" })).toBeNull();

    fireEvent.click(button("Sprint 11"));
    expect(screen.queryByRole("button", { name: "Sprint 12", expanded: true })).toBeNull();
    expect(items()).toEqual([]);
  });

  it("open the one that a link leads to, also a finished one", async () => {
    await addRunning();
    const old = await addCycle("Sprint 10", "2026-11-23", "2026-12-06", "The first version");
    await addDone("Draw the logo", old.id);
    await open(old.id);
    expect(document.querySelector("details")?.open).toBe(true);
    expect(openCycle()).toEqual(["Sprint 10"]);
    screen.getByText("The first version");
    await shows("✓ Draw the logo");
  });
});

describe("the items of a cycle", () => {
  it("can be new ones, with everything one line can say", async () => {
    await addRunning();
    await open();
    await screen.findByText(/^Nothing is in this cycle yet/);
    fireEvent.change(screen.getByLabelText("Add item to Sprint 12"), {
      target: { value: "Choose photos !high due:tomorrow" },
    });
    fireEvent.click(button("Add item"));
    await shows("Choose photos");
    await screen.findByText(/0 of 1 done/);
    const [item] = (await api.listItems({ spaceId })).items;
    expect(item).toMatchObject({
      title: "Choose photos",
      priority: "high",
      dueAt: "2026-12-23T23:59:59.000Z",
    });
  });

  it("can be some that are there already, found by their title", async () => {
    await addItem("Buy a name", {
      cycleId: (await addCycle("Old", "2026-11-01", "2026-11-07")).id,
    });
    await addItem("Choose photos");
    await addItem("Write the text", { priority: "urgent" });
    await addRunning();
    await open();
    await click("Add existing items");
    const picker = within(screen.getByRole("region", { name: "Items to add to Sprint 12" }));
    await picker.findByText("Choose photos");
    expect(
      picker
        .getAllByRole("button", { name: /^Add "/ })
        .map((element) => element.getAttribute("aria-label")),
    ).toEqual(['Add "Write the text" to Sprint 12', 'Add "Choose photos" to Sprint 12']);

    fireEvent.change(picker.getByLabelText("Search items without a cycle"), {
      target: { value: "photo" },
    });
    await waitFor(() => expect(picker.queryByText("Write the text")).toBeNull());
    fireEvent.click(picker.getByRole("button", { name: 'Add "Choose photos" to Sprint 12' }));
    await screen.findByText('Added "Choose photos" to Sprint 12');
    await shows("Choose photos");
    await picker.findByText("No items without a cycle match this.");

    fireEvent.click(button("Undo"));
    await shows();
    await picker.findByText("Choose photos");
    fireEvent.click(picker.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("region", { name: "Items to add to Sprint 12" })).toBeNull();
  });

  it("can leave it again, which can be undone", async () => {
    await addItem("Choose photos", { cycleId: (await addRunning()).id });
    await open();
    await shows("Choose photos");
    await pick("Choose photos", "Remove from cycle");
    await screen.findByText('Removed "Choose photos" from Sprint 12');
    await shows();
    fireEvent.click(button("Undo"));
    await shows("Choose photos");
  });

  it("are rows as in a list, for the keyboard and for several at once", async () => {
    const { id: cycleId } = await addRunning();
    for (const title of ["One", "Two", "Three"]) await addItem(title, { cycleId });
    const { onOpenItem } = await open();
    await shows("One", "Three", "Two");
    const first = items()[0];
    fireEvent.keyDown(document.body, { key: "j" });
    fireEvent.keyDown(document.body, { key: "o" });
    expect(onOpenItem).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: "x" });
    await screen.findByText(`Completed "${first}"`);
    await screen.findByText(/1 of 3 done/);
    // Done ones come last
    await waitFor(() => expect(items()[2]).toBe(`✓ ${first}`));

    fireEvent.click(button("Select"));
    for (const title of ["One", "Two"]) fireEvent.click(screen.getByLabelText(`Select "${title}"`));
    screen.getByText("2 selected");
    fireEvent.click(await screen.findByRole("button", { name: "Bulk set cycle" }));
    fireEvent.click(
      within(screen.getByRole("listbox", { name: "Bulk set cycle" })).getByRole("option", {
        name: "No cycle",
      }),
    );
    await waitFor(() => expect(items()).toHaveLength(1));
  });
});

describe("a new cycle", () => {
  const cycle = (name: string, startDate: string, endDate: string, status = "active") =>
    ({ name, startDate, endDate, status }) as Cycle;
  const suggest = (...cycles: Cycle[]) => {
    const { name, startDate, endDate } = suggestCycle(cycles, TODAY);
    return [name, startDate, endDate];
  };

  it("comes right after the last one, and is as long", () => {
    expect(suggest()).toEqual(["", TODAY, "2027-01-04"]);
    expect(
      suggest(
        cycle("Sprint 12", "2026-12-14", "2026-12-27"),
        cycle("Sprint 11", "2026-11-30", "2026-12-13", "completed"),
      ),
    ).toEqual(["Sprint 13", "2026-12-28", "2027-01-10"]);
    expect(
      suggest(
        cycle("Sprint 12", "2026-12-14", "2026-12-27"),
        cycle("Sprint 13", "2026-12-28", "2027-01-03", "upcoming"),
      ),
    ).toEqual(["Sprint 14", "2027-01-04", "2027-01-10"]);
  });

  it("keeps to the usual days of the week", () => {
    // From Monday to Friday, so the weekend is free
    expect(suggest(cycle("Week 1", "2026-12-21", "2026-12-25"))).toEqual([
      "Week 2",
      "2026-12-28",
      "2027-01-01",
    ]);
    expect(suggest(cycle("Sprint 1", "2026-12-07", "2026-12-18", "completed"))).toEqual([
      "Sprint 2",
      "2026-12-21",
      "2027-01-01",
    ]);
    // It is Tuesday, and the last one ended on Sunday
    expect(suggest(cycle("Sprint 1", "2026-12-07", "2026-12-20", "overdue"))).toEqual([
      "Sprint 2",
      "2026-12-21",
      "2027-01-03",
    ]);
  });

  it("starts today after a break, or when the last one was finished early", () => {
    expect(suggest(cycle("Sprint 1", "2026-11-02", "2026-11-08", "completed"))).toEqual([
      "Sprint 2",
      TODAY,
      "2026-12-28",
    ]);
    expect(suggest(cycle("Sprint 1", "2026-12-21", "2027-01-03", "completed"))).toEqual([
      "Sprint 2",
      TODAY,
      "2027-01-04",
    ]);
  });

  it("only gets a name that surely follows", () => {
    const nameAfter = (name: string) => suggest(cycle(name, "2026-12-14", "2026-12-27"))[0];
    expect(nameAfter("Sprint 12 — Offline sync")).toBe("Sprint 13");
    expect(nameAfter("Sprint 09")).toBe("Sprint 10");
    expect(nameAfter("Iteration #99")).toBe("Iteration #100");
    for (const name of ["Winter", "January 2027", "2026-12", "v0.9 clean-up"]) {
      expect(nameAfter(name)).toBe("");
    }
  });

  it("is suggested, can be changed, and is open afterwards", async () => {
    await addRunning();
    await open();
    fireEvent.click(button("New cycle"));
    expect([field("Name"), field("From"), field("To")].map(({ value }) => value)).toEqual([
      "Sprint 13",
      "2027-01-04",
      "2027-01-17",
    ]);
    expect(isChosen(/^2 weeks$/)).toBe(true);
    fill("Name", " Launch ");
    // It stays as long when it starts on another day
    fill("From", "2027-01-11");
    fireEvent.blur(field("From"));
    expect(field("To").value).toBe("2027-01-24");
    choose(/^1 week$/);
    expect(field("To").value).toBe("2027-01-17");
    fill("What is it for? (optional)", "Everyone can use it");
    submit("Add cycle");
    await isClosed();
    await waitFor(() => expect(openCycle()).toEqual(["Launch"]));
    screen.getByText("Everyone can use it");
    expect(outline().at(-1)).toBe("Launch: Jan 11 – 17, 2027 · starts in 20 days · no items yet");
  });

  it("can't end before it starts, and says so", async () => {
    await open();
    fireEvent.click(button("New cycle"));
    expect(field("Name").value).toBe("");
    fill("Name", "Launch");
    fill("To", "2026-12-01");
    fireEvent.blur(field("To"));
    dialog().getByText("A cycle can't end before it starts.");
    expect(dialog().getByRole<HTMLButtonElement>("button", { name: "Add cycle" }).disabled).toBe(
      true,
    );
  });

  it("keeps what was typed when it can't be saved", async () => {
    await open();
    fireEvent.click(button("New cycle"));
    fill("Name", "Launch");
    server.answerInstead = (request) =>
      request.startsWith("POST ")
        ? Response.json({ error: "The disk is full" }, { status: 500 })
        : undefined;
    submit("Add cycle");
    await dialog().findByText("The disk is full");
    expect(field("Name").value).toBe("Launch");
    server.answerInstead = null;
    submit("Add cycle");
    await isClosed();
    expect(await saved()).toEqual({ Launch: ["active"] });
  });
});

describe("finishing a cycle", () => {
  it("moves what is still open to the one that runs now", async () => {
    await addOverdue();
    await addRunning();
    await open();
    await click('Finish "Sprint 11"');
    await dialog().findByText("1 item is still open. What should happen to it?");
    expect(isChosen(/^Move it to “Sprint 12”/)).toBe(true);
    submit("Finish cycle");
    await isClosed();
    await screen.findByText("Finished “Sprint 11” and moved 1 item to “Sprint 12”");
    expect(await saved()).toEqual({
      "Sprint 11": ["completed", "Buy a name"],
      "Sprint 12": ["active", "Write the text"],
    });
    expect(openCycle()).toEqual(["Sprint 12"]);
    await shows("Write the text");
    expect(outline()[0]).toBe("Now");

    fireEvent.click(button("Undo"));
    await screen.findByText("Time is up");
    expect(await saved()).toEqual({
      "Sprint 11": ["overdue", "Buy a name", "Write the text"],
      "Sprint 12": ["active"],
    });
  });

  it("can start the next one with it", async () => {
    await addOverdue();
    await open();
    await click('Finish "Sprint 11"');
    await waitFor(() => expect(isChosen(/^Move it to a new cycle$/)).toBe(true));
    expect([field("Name"), field("From"), field("To")].map(({ value }) => value)).toEqual([
      "Sprint 12",
      "2026-12-21",
      "2027-01-03",
    ]);
    submit("Finish cycle");
    await isClosed();
    await screen.findByText("Finished “Sprint 11” and moved 1 item to “Sprint 12”");
    expect(await saved()).toEqual({
      "Sprint 11": ["completed", "Buy a name"],
      "Sprint 12": ["active", "Write the text"],
    });
    expect(openCycle()).toEqual(["Sprint 12"]);

    // One step takes all of it back
    fireEvent.click(button("Undo"));
    await screen.findByText("Time is up");
    expect(await saved()).toEqual({ "Sprint 11": ["overdue", "Buy a name", "Write the text"] });
  });

  it("leaves no new cycle behind when it fails", async () => {
    await addOverdue();
    await open();
    await click('Finish "Sprint 11"');
    await waitFor(() => expect(isChosen(/^Move it to a new cycle$/)).toBe(true));
    server.answerInstead = (request) =>
      request.endsWith("/finish")
        ? Response.json({ error: "Not now" }, { status: 500 })
        : undefined;
    submit("Finish cycle");
    await dialog().findByText("Not now");
    expect(await saved()).toEqual({ "Sprint 11": ["overdue", "Buy a name", "Write the text"] });
  });

  it("can take the open items out, or leave them in", async () => {
    await addItem("Fix the menu", { cycleId: (await addOverdue()).id });
    await open();
    await click('Finish "Sprint 11"');
    await dialog().findByText("2 items are still open. What should happen to them?");
    choose(/^Take them out of the cycle$/);
    expect(dialog().queryByLabelText("Name")).toBeNull();
    submit("Finish cycle");
    await screen.findByText("Finished “Sprint 11” and took 2 items out of it");
    expect(await saved()).toEqual({ "Sprint 11": ["completed", "Buy a name"] });

    fireEvent.click(button("Undo"));
    await click('Finish "Sprint 11"');
    await waitFor(() => expect(isChosen(/^Move them to a new cycle$/)).toBe(true));
    choose(/^Leave them in it$/);
    submit("Finish cycle");
    await screen.findByText("Finished “Sprint 11”");
    expect(await saved()).toEqual({
      "Sprint 11": ["completed", "Buy a name", "Fix the menu", "Write the text"],
    });
  });

  it("takes no question when everything is done", async () => {
    await addDone("Choose photos", (await addRunning()).id);
    await open();
    await pick("Sprint 12", "Finish");
    await screen.findByText("Finished “Sprint 12”");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(outline()[0]).toBe("Finished (1)"));
  });
});

describe("changing a cycle", () => {
  it("edits its name, days and purpose", async () => {
    await addRunning();
    await open();
    await pick("Sprint 12", "Edit...");
    fill("Name", "Launch");
    fill("To", "2026-12-24");
    fireEvent.blur(field("To"));
    submit("Save");
    await isClosed();
    await waitFor(() =>
      expect(outline()[1]).toBe("Launch: Dec 21 – 24 · 2 days left · no items yet"),
    );
  });

  it("starts one that was still to come", async () => {
    await addCycle("Sprint 13", "2027-01-04", "2027-01-17");
    await open();
    await pick("Sprint 13", "Start today");
    await screen.findByText("“Sprint 13” starts today");
    await waitFor(() =>
      expect(outline()).toEqual([
        "Now",
        "Sprint 13: Dec 22 – Jan 17 · 26 days left · no items yet",
      ]),
    );
  });

  it("goes on with a finished one, with a later end if it needs one", async () => {
    const { id } = await addRunning();
    await api.finishCycle(spaceId, id, {});
    await addCycle("Sprint 10", "2026-11-23", "2026-12-06");
    await open();
    await pick("Sprint 12", "Reopen");
    await screen.findByText("Reopened “Sprint 12”");
    await waitFor(async () => expect(await saved()).toMatchObject({ "Sprint 12": ["active"] }));

    await pick("Sprint 10", "Reopen...");
    expect(field("From").value).toBe("2026-11-23");
    expect(field("To").value).toBe("2026-12-28");
    submit("Reopen");
    await isClosed();
    expect(await saved()).toEqual({ "Sprint 10": ["active"], "Sprint 12": ["active"] });
  });

  it("deletes one, and says that its items stay", async () => {
    await addOverdue();
    await open();
    await pick("Sprint 11", "Delete");
    await screen.findByText("Deleted “Sprint 11”. Its 2 items stayed in the Space.");
    await screen.findByText(/^No cycles yet/);
    expect((await api.listItems({ spaceId, cycleId: null })).items).toHaveLength(2);
    fireEvent.click(button("Undo"));
    await screen.findByText("Sprint 11");
    expect(await saved()).toEqual({ "Sprint 11": ["overdue", "Buy a name", "Write the text"] });
  });
});

describe("a cycle whose time is up", () => {
  it("shows on Today until someone finishes it", async () => {
    await addOverdue();
    await addRunning();
    const bootstrap = await api.getBootstrap(TODAY);
    const moduleState = bootstrap.modules.find(({ manifest }) => manifest.id === "today");
    if (!moduleState) throw new Error("There is no Today");
    const { history } = showAt(
      "/today",
      <TodayView bootstrap={bootstrap} moduleState={moduleState} onOpenItem={() => {}} />,
    );
    const part = within(await screen.findByRole("region", { name: "Cycles to finish" }));
    expect(text(part.getByText(/still open/))).toBe(
      "Website · Dec 7 – 20 · 1 of 2 done · 1 still open",
    );
    fireEvent.click(part.getByRole("button", { name: 'Finish "Sprint 11"' }));
    await waitFor(() => expect(isChosen(/^Move it to “Sprint 12”/)).toBe(true));
    submit("Finish cycle");
    await isClosed();
    expect(await saved()).toMatchObject({ "Sprint 11": ["completed", "Buy a name"] });

    await act(async () => fireEvent.click(part.getByText("Sprint 11")));
    expect(history.location.href).toMatch(/^\/s\/website\?view=cycles&cycle=/);
  });
});
