import type { UpdateItemInput } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { SpaceSettingsPage } from "../space-settings/SpaceSettingsPage.tsx";
import { type SpaceSettingsSectionId, spaceSettingsSections } from "../space-settings/sections.ts";
import { TODAY } from "./fixtures.tsx";
import { button, choices, choose, click, fillIn, select, textbox, undo } from "./openPanel.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

let server: RealServer;
let spaceId: string;
const onDeleted = vi.fn();

beforeEach(async () => {
  server = await startServer();
  spaceId = (await api.createSpace({ name: "Garden", template: "project" })).space.id;
  onDeleted.mockClear();
});

afterEach(async () => {
  cleanup();
  await server.stop();
  resetItemMutationStateForTests();
});

/** The settings of the Space at the address, with what the server has right now. */
function Page() {
  const section = useRouterState({ select: ({ location }) => location.pathname.split("/").at(-1) });
  const { data } = useQuery({
    queryKey: queryKeys.bootstrap(TODAY),
    queryFn: () => api.getBootstrap(TODAY),
  });
  const entry = data?.spaces.find(({ space }) => space.id === spaceId);
  const sectionId = entry && spaceSettingsSections(entry).find(({ id }) => id === section)?.id;
  return (
    data &&
    entry &&
    sectionId && (
      <SpaceSettingsPage
        entry={entry}
        labels={data.labels}
        spaces={data.spaces}
        sectionId={sectionId}
        onDeleted={onDeleted}
      />
    )
  );
}

async function open(section: SpaceSettingsSectionId) {
  showAt(`/s/garden/settings/${section}`, <Page />);
  await screen.findByRole("heading", { name: "Space settings" });
}

/** What the server has for the Space. */
async function load() {
  const { spaces } = await api.getBootstrap(TODAY);
  const entry = spaces.find(({ space }) => space.id === spaceId);
  if (!entry) throw new Error("The Space is gone");
  return entry;
}

const addItem = async (title: string, change: UpdateItemInput = {}) => {
  const { item } = await api.createItem({ title, spaceId });
  return (await api.updateItem(item.id, change)).item;
};

const ACTIONS = "Actions for ";
/** What the page lists, in its order. */
const listed = () =>
  screen
    .queryAllByRole("button", { name: new RegExp(`^${ACTIONS}`) })
    .map((menu) => menu.getAttribute("aria-label")?.slice(ACTIONS.length + 1, -1));
const isListed = (...names: string[]) => waitFor(() => expect(listed()).toEqual(names));
/** The whole row of something: its name, and what else there is to know about it. */
const row = (name: string) =>
  button(`${ACTIONS}"${name}"`).closest("li")?.querySelector("button")?.textContent;

function pick(name: string, entry: string) {
  click(`${ACTIONS}"${name}"`);
  fireEvent.click(screen.getByRole("menuitem", { name: entry }));
}

/** Writes in a field of a dialog, which saves with its button. */
const write = (name: string, value: string) =>
  fireEvent.change(textbox(name), { target: { value } });
const isClosed = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
const color = (name: string) => screen.getByRole<HTMLInputElement>("radio", { name });

describe("what a Space is", () => {
  it("can get another name, description and color, and each of them can be undone", async () => {
    await open("general");
    fillIn("Name", "Kitchen garden");
    await screen.findByText("Renamed the Space to “Kitchen garden”");
    await screen.findByRole("link", { name: "Kitchen garden" });
    fillIn("Description", "Beds\nand pots");
    await screen.findByText("Changed the description of “Kitchen garden”");
    fireEvent.click(color("Green"));
    await screen.findByText("Changed the color of “Kitchen garden”");
    const { space } = await load();
    expect(space).toMatchObject({ name: "Kitchen garden", description: "Beds and pots" });
    await waitFor(() => expect(color("Green").checked).toBe(true));

    await undo("Renamed the Space to “Kitchen garden”");
    await waitFor(() => expect(textbox("Name").value).toBe("Garden"));
    expect(textbox("Description").value).toBe("Beds and pots");

    // A Space can't do without a name
    fillIn("Name", " ");
    await waitFor(() => expect(textbox("Name").value).toBe("Garden"));
    expect((await load()).space.name).toBe("Garden");
  });

  it("shows what Git knows about the project folder, and what is wrong with a path", async () => {
    await open("general");
    const FOLDER = "Folder on this computer";
    fillIn(FOLDER, "projects/garden");
    await screen.findByText('Write the whole path, such as "~/projects/website".');
    expect(textbox(FOLDER).getAttribute("aria-invalid")).toBe("true");

    const repo = { available: true, branch: "main", totalChangedFiles: 3 };
    server.answerInstead = (request) =>
      request.endsWith("/repo") ? Response.json({ repo }) : undefined;
    fillIn(FOLDER, "/home/alex/garden");
    await screen.findByText("On the branch “main”, with 3 changed files.");
    expect(textbox(FOLDER).getAttribute("aria-invalid")).toBe("false");

    fillIn(FOLDER, "");
    await screen.findByText("Removed the project folder of “Garden”");
    await waitFor(() => expect(screen.queryByText(/^On the branch/)).toBeNull());
    expect((await load()).space.repoPath).toBeNull();
  });

  it("is deleted only after a question, and comes back with Undo", async () => {
    await open("general");
    click("Delete...");
    screen.getByRole("dialog", { name: "Delete “Garden”?" });
    expect(onDeleted).not.toHaveBeenCalled();
    click("Delete");
    await screen.findByText("Deleted the Space “Garden”");
    expect(onDeleted).toHaveBeenCalledTimes(1);
    await expect(load()).rejects.toThrow("gone");
    await undo("Deleted the Space “Garden”");
    await screen.findByRole("link", { name: "Garden" });
  });

  it("warns in the Delete Space dialog when pages in the Space belong to items elsewhere", async () => {
    const newFlat = (await api.createSpace({ name: "New flat", template: "project" })).space;
    const kitchen = (await api.createSpace({ name: "Kitchen", template: "project" })).space;
    const flatItem = (await api.createItem({ title: "Measure the rooms", spaceId: newFlat.id }))
      .item;
    const kitchenItem1 = (await api.createItem({ title: "Buy tiles", spaceId: kitchen.id })).item;
    const kitchenItem2 = (await api.createItem({ title: "Paint wall", spaceId: kitchen.id })).item;

    await api.createPage({
      spaceId,
      title: "Measure the rooms · Notes",
      linkedItemId: flatItem.id,
    });
    await api.createPage({ spaceId, title: "Tile quotes", linkedItemId: kitchenItem1.id });
    await api.createPage({ spaceId, title: "Paint shades", linkedItemId: kitchenItem2.id });

    await open("general");
    click("Delete...");
    const dialog = within(screen.getByRole("dialog", { name: "Delete “Garden”?" }));
    await dialog.findByText("1 page belongs to an item in New flat.");
    await dialog.findByText("2 pages belong to items in Kitchen.");
  });

  it("has modules of its own, and settings for those that are on", async () => {
    await api.setModule("habits", { globalMode: "disabled" });
    await open("modules");
    const sections = () =>
      within(screen.getByRole("navigation"))
        .getAllByRole("link")
        .map(({ textContent }) => textContent);
    const module = (name: string) =>
      screen.getByRole<HTMLButtonElement>("switch", { name: `${name} in Garden` });
    expect(sections()).toContain("Custom fields");
    expect(module("Habits").disabled).toBe(true);
    screen.getByRole("link", { name: "Off in all Spaces" });

    fireEvent.click(module("Custom fields"));
    await waitFor(() => expect(sections()).not.toContain("Custom fields"));
    await undo("Turned off Custom fields in “Garden”");
    await waitFor(() => expect(sections()).toContain("Custom fields"));
  });
});

describe("the statuses of a Space", () => {
  const STATUSES = ["Backlog", "Todo", "In Progress", "Done", "Canceled"];

  it("can be added, renamed and moved, and each change can be undone", async () => {
    await open("statuses");
    expect(listed()).toEqual(STATUSES);
    expect(row("Todo")).toBe("TodoNew items start here");

    click("Add status");
    write("Name", "In review");
    choose("Kind", "In progress");
    fireEvent.click(color("Pink"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Add status" }));
    await screen.findByText("Added the status “In review”");
    await isListed("Backlog", "Todo", "In Progress", "In review", "Done", "Canceled");
    expect(row("In review")).toBe("In reviewIn progress");

    pick("In review", "Move up");
    await isListed("Backlog", "Todo", "In review", "In Progress", "Done", "Canceled");
    await undo("Moved “In review”");
    await isListed("Backlog", "Todo", "In Progress", "In review", "Done", "Canceled");

    fireEvent.click(screen.getByText("In review"));
    expect(color("Pink").checked).toBe(true);
    write("Name", "Testing");
    click("Save");
    await isListed("Backlog", "Todo", "In Progress", "Testing", "Done", "Canceled");
    await undo("Changed the status “Testing”");
    await isListed("Backlog", "Todo", "In Progress", "In review", "Done", "Canceled");
  });

  it("decide where new items start", async () => {
    await open("statuses");
    pick("Backlog", "Start new items here");
    await screen.findByText("New items start with “Backlog”");
    await waitFor(() => expect(row("Backlog")).toContain("New items start here"));
    expect(row("Todo")).toBe("Todo");
    const { id } = await addItem("Buy wood");
    const backlog = (await load()).statuses.find(({ name }) => name === "Backlog");
    expect((await api.getItem(id)).item.statusId).toBe(backlog?.id);
    // What is done can't be where new items start
    click(`${ACTIONS}"Done"`);
    expect(screen.queryByRole("menuitem", { name: "Start new items here" })).toBeNull();
  });

  it("give their items another status when they go, and come back with them", async () => {
    const { statuses } = await load();
    const statusId = (name: string) => statuses.find((status) => status.name === name)?.id ?? "";
    const wood = await addItem("Buy wood", { statusId: statusId("Done") });
    await addItem("Paint", { statusId: statusId("Done") });
    const statusOf = async ({ id }: { id: string }) => (await api.getItem(id)).item.statusId;
    await open("statuses");

    pick("Done", "Delete...");
    screen.getByRole("dialog", { name: "Delete “Done”?" });
    const QUESTION = "Its 2 items need another status";
    await screen.findByRole("combobox", { name: QUESTION });
    // Nobody but the person knows whether they are open again
    expect(choices(QUESTION)).toEqual([
      "Choose one",
      ["Choose one", "Backlog", "Todo", "In Progress", "Canceled"],
    ]);
    expect(button("Delete").disabled).toBe(true);
    choose(QUESTION, "Todo");
    screen.getByText("They are open again then.");
    choose(QUESTION, "Canceled");
    screen.getByText("They count as canceled then.");
    click("Delete");
    await isClosed();
    await isListed("Backlog", "Todo", "In Progress", "Canceled");
    expect(await statusOf(wood)).toBe(statusId("Canceled"));

    await undo("Deleted the status “Done”");
    await isListed(...STATUSES);
    expect(await statusOf(wood)).toBe(statusId("Done"));
  });

  it("go without a question when no item has them, but one open status stays", async () => {
    await open("statuses");
    for (const name of ["Backlog", "In Progress"]) {
      pick(name, "Delete...");
      await screen.findByText("No item has this status.");
      click("Delete");
      await isClosed();
      await waitFor(() => expect(listed()).not.toContain(name));
    }
    pick("Todo", "Delete...");
    screen.getByRole("dialog", { name: "“Todo” is the only open status" });
    click("OK");
    await isClosed();
    await isListed("Todo", "Done", "Canceled");
  });
});

describe("the labels of a Space", () => {
  it("can be added, changed and deleted, also those for all Spaces", async () => {
    await open("labels");
    screen.getByText("No labels yet.");
    const add = () => {
      click("Add label");
      return within(screen.getByRole("dialog")).getByRole("button", { name: "Add label" });
    };
    let submit = add();
    write("Name", "outside");
    fireEvent.click(submit);
    await isListed("outside");

    // The dialog says itself what is wrong
    submit = add();
    write("Name", "Outside");
    fireEvent.click(submit);
    expect((await screen.findByRole("alert")).textContent).toBe(
      'There is already a label "Outside"',
    );
    write("Name", "Urgent");
    fireEvent.click(screen.getByRole("checkbox", { name: "For all Spaces" }));
    fireEvent.click(submit);
    await isClosed();
    await isListed("Urgent", "outside");
    expect(row("Urgent")).toBe("UrgentIn all Spaces · 0 items");
    expect(row("outside")).toBe("outside0 items");

    const label = (await api.getBootstrap(TODAY)).labels.find(({ name }) => name === "outside");
    const wood = await addItem("Buy wood", { labelIds: [label?.id ?? ""] });
    pick("outside", "Edit...");
    write("Name", "outdoors");
    fireEvent.click(color("Orange"));
    click("Save");
    await isListed("Urgent", "outdoors");
    await waitFor(() => expect(row("outdoors")).toBe("outdoors1 item, 1 open"));

    pick("outdoors", "Delete");
    await isListed("Urgent");
    expect((await api.getItem(wood.id)).item.labelIds).toEqual([]);
    await undo("Deleted the label “outdoors” from 1 item");
    await isListed("Urgent", "outdoors");
    expect((await api.getItem(wood.id)).item.labelIds).toEqual([label?.id]);

    // Deleting a label with 0 items uses the plain message without "from 0 items"
    pick("Urgent", "Delete");
    await isListed("outdoors");
    await screen.findByText("Deleted the label “Urgent”");
  });

  it("shows usage counts, prompts when another Space already has a label, promotes to all Spaces, and merges duplicate names with Undo", async () => {
    const home = (await api.createSpace({ name: "Home", template: "project" })).space;
    const shop = (await api.createSpace({ name: "Shop", template: "project" })).space;
    const { label: homePhone } = await api.createLabel({
      spaceId: home.id,
      name: "phone",
      color: "#3b82f6",
    });
    const { label: shopPhone } = await api.createLabel({
      spaceId: shop.id,
      name: "phone",
      color: "#10b981",
    });
    const homeItem = (
      await api.createItem({ title: "Call plumber", spaceId: home.id, labelIds: [homePhone.id] })
    ).item;
    const shopItem = (
      await api.createItem({ title: "Call baker", spaceId: shop.id, labelIds: [shopPhone.id] })
    ).item;

    await open("labels");

    // 1. Add label warns when other Spaces already have that name, with quick action to combine for all Spaces
    click("Add label");
    write("Name", "phone");
    await screen.findByText(
      "There is already a “phone” in Home and Shop. Use one for all Spaces instead?",
    );
    click("Use one for all Spaces");
    await isClosed();
    await isListed("phone");
    expect(row("phone")).toBe("phoneIn all Spaces · 2 items, 2 open");
    expect((await api.getItem(homeItem.id)).item.labelIds).toEqual([homePhone.id]);
    expect((await api.getItem(shopItem.id)).item.labelIds).toEqual([homePhone.id]);

    // Undo restores both separate Space labels!
    await undo("Combined “phone” for all Spaces");
    await waitFor(() => expect(listed()).toEqual([]));
    expect((await api.getItem(shopItem.id)).item.labelIds).toEqual([shopPhone.id]);

    // 2. Edit label -> toggle "For all Spaces" prompts naming the other Spaces and combines cleanly
    const { label: gardenPhone } = await api.createLabel({
      spaceId,
      name: "phone",
      color: "#f59e0b",
    });
    const { label: gardenCalls } = await api.createLabel({
      spaceId,
      name: "calls",
      color: "#ec4899",
    });
    const g1 = await addItem("Call landscaper", { labelIds: [gardenPhone.id] });
    const g2 = await addItem("Call nursery", { labelIds: [gardenPhone.id] });
    // Refresh settings view after external setup
    cleanup();
    await open("labels");
    await isListed("calls", "phone");
    expect(row("phone")).toBe("phone2 items, 2 open");

    // 3. Edit label -> rename "phone" to existing "calls" offers Merge with item count + Undo
    pick("phone", "Edit...");
    write("Name", "calls");
    await screen.findByText(
      "There is already a label “calls”. Put “calls” on the 2 items that have “phone”, and delete “phone”?",
    );
    click("Merge");
    await isClosed();
    await isListed("calls");
    expect(row("calls")).toBe("calls2 items, 2 open");
    expect((await api.getItem(g1.id)).item.labelIds).toEqual([gardenCalls.id]);
    expect((await api.getItem(g2.id)).item.labelIds).toEqual([gardenCalls.id]);

    await undo("Merged “phone” into “calls”");
    await isListed("calls", "phone");
    expect((await api.getItem(g1.id)).item.labelIds).toEqual([gardenPhone.id]);

    // 4. Edit label -> toggle "For all Spaces" on Garden's "phone" asks to combine with Home and Shop
    pick("phone", "Edit...");
    fireEvent.click(screen.getByRole("checkbox", { name: "For all Spaces" }));
    await screen.findByText(
      "There is already a “phone” in Home and Shop. Combine them with “phone” for all Spaces?",
    );
    click("Merge for all Spaces");
    await isClosed();
    await isListed("phone", "calls");
    expect(row("phone")).toBe("phoneIn all Spaces · 4 items, 4 open");
    expect((await api.getItem(homeItem.id)).item.labelIds).toEqual([gardenPhone.id]);
    expect((await api.getItem(shopItem.id)).item.labelIds).toEqual([gardenPhone.id]);

    await undo("Combined “phone” for all Spaces");
    await isListed("calls", "phone");
    expect(row("phone")).toBe("phone2 items, 2 open");
    expect((await api.getItem(homeItem.id)).item.labelIds).toEqual([homePhone.id]);
    expect((await api.getItem(shopItem.id)).item.labelIds).toEqual([shopPhone.id]);
  });
});

describe("the custom fields of a Space", () => {
  it("can be added, changed, moved and deleted", async () => {
    await open("fields");
    screen.getByText("No fields yet.");
    const add = () => {
      click("Add field");
      return within(screen.getByRole("dialog")).getByRole<HTMLButtonElement>("button", {
        name: "Add field",
      });
    };
    let submit = add();
    write("Name", "Size");
    choose("What it holds", "Choice");
    expect(submit.disabled).toBe(true);
    write("Choices, one per line", "Small\n\n Large \nSmall");
    fireEvent.click(submit);
    await isListed("Size");
    expect(row("Size")).toBe("SizeChoice: Small, Large");

    submit = add();
    write("Name", "Cost");
    choose("What it holds", "Number");
    fireEvent.click(submit);
    await isListed("Size", "Cost");
    pick("Cost", "Move up");
    await isListed("Cost", "Size");

    const wood = await addItem("Buy wood", { fields: { size: "Small", cost: 12 } });
    pick("Size", "Edit...");
    expect(select("What it holds").disabled).toBe(true);
    write("Name", "How big");
    write("Choices, one per line", "Small\nMedium\nLarge");
    click("Save");
    await isListed("Cost", "How big");
    expect(row("How big")).toBe("How bigChoice: Small, Medium, Large");
    // The items keep what they have
    expect((await api.getItem(wood.id)).item.fields).toEqual({ size: "Small", cost: 12 });

    pick("Cost", "Delete");
    await isListed("How big");
    await undo("Deleted the field “Cost”");
    await isListed("Cost", "How big");
  });

  it("tells whether old values come back when re-adding a deleted field name", async () => {
    const { field: cost } = await api.createFieldDefinition({
      spaceId,
      label: "Cost",
      type: "number",
      options: [],
    });
    const first = await addItem("Buy wood", { fields: { [cost.key]: 50 } });
    const second = await addItem("Buy nails", { fields: { [cost.key]: 12 } });
    await api.deleteFieldDefinition(spaceId, cost.id);

    await open("fields");
    click("Add field");
    write("Name", "Cost");
    // Default type in dialog is Text (different from deleted Number)
    await screen.findByText(
      "2 items still have a value for “Cost” as a Number. They won't come back under this field.",
    );

    // Switching to Number (same name + same kind) tells the user they come back
    choose("What it holds", "Number");
    await screen.findByText("2 items still have a value for “Cost”. They come back.");

    const submit = within(screen.getByRole("dialog")).getByRole<HTMLButtonElement>("button", {
      name: "Add field",
    });
    fireEvent.click(submit);
    await isListed("Cost");

    const loaded = (await load()).fieldDefinitions.find((f) => f.label === "Cost");
    expect(loaded?.key).toBe(cost.key);
    expect((await api.getItem(first.id)).item.fields[cost.key]).toBe(50);
    expect((await api.getItem(second.id)).item.fields[cost.key]).toBe(12);
  });

  it("say what is wrong before a list of choices can be saved", async () => {
    await open("fields");
    click("Add field");
    write("Name", "Size");
    choose("What it holds", "Choice");
    write("Choices, one per line", Array.from({ length: 51 }, (_, index) => `${index}`).join("\n"));
    screen.getByText("There is room for 50 lines, and these are 51.");
    write("Choices, one per line", `Small\n${"x".repeat(61)}`);
    screen.getByText(`“${"x".repeat(40)}…” is longer than 60 letters.`);
  });

  it("can hold the dates of repeating requests", async () => {
    const addField = (label: string, type: "date" | "number") =>
      api.createFieldDefinition({ spaceId, label, type, options: [] });
    await open("fields");
    screen.getByText(/^To turn this on, add a field for the day it arrived first\./);
    cleanup();

    await addField("Date in", "date");
    await addField("Wanted", "date");
    await addField("Lead", "number");
    await open("fields");
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
    expect(choices("The day it arrived")).toEqual(["Off", ["Off", "Date in", "Wanted"]]);
    choose("The day it arrived", "Date in");
    await screen.findByText("Turned on repeating requests in “Garden”");
    await screen.findByRole("combobox", { name: "The day you want it" });
    // A field can only hold one of the dates
    expect(choices("The day you want it")).toEqual(["No field", ["No field", "Wanted"]]);
    choose("How many days before to ask", "Lead");
    await screen.findByText("Changed the fields for repeating requests");
    const requests = async () => (await load()).space.settings.requests;
    expect(await requests()).toEqual({ arrived: "date_in", leadDays: "lead" });

    await waitFor(() => expect(choices("How many days before to ask")[0]).toBe("Lead"));
    choose("The day it arrived", "Off");
    await undo("Turned off repeating requests in “Garden”");
    await waitFor(async () =>
      expect(await requests()).toEqual({ arrived: "date_in", leadDays: "lead" }),
    );
  });
});

describe("the templates of a Space", () => {
  it("can be added, changed and deleted", async () => {
    const { label } = await api.createLabel({ spaceId, name: "outside", color: "#22c55e" });
    await open("templates");
    screen.getByText(/^No templates yet\./);
    click("Add template");
    const submit = within(screen.getByRole("dialog")).getByRole<HTMLButtonElement>("button", {
      name: "Add template",
    });
    write("Name of the template", "Repair");
    expect(submit.disabled).toBe(true);
    write("Title of its items", "Repair the …");
    choose("Priority", "High");
    write("Subtasks, one per line", "Buy parts\n\nTry it out\n");
    fireEvent.click(screen.getByRole("checkbox", { name: "outside" }));
    fireEvent.click(submit);
    await isListed("Repair");
    expect(row("Repair")).toBe("RepairRepair the … · 2 subtasks");
    expect((await load()).space.settings.itemTemplates).toMatchObject([
      { priority: "high", subtasks: ["Buy parts", "Try it out"], labelIds: [label.id] },
    ]);

    pick("Repair", "Edit...");
    expect(choices("Priority")[0]).toBe("High");
    write("Title of its items", "Repair");
    click("Save");
    await waitFor(() => expect(row("Repair")).toBe("Repair2 subtasks"));
    pick("Repair", "Delete");
    await screen.findByText(/^No templates yet\./);
    await undo("Deleted the template “Repair”");
    await isListed("Repair");
  });
});

describe("the instructions for agents in a Space", () => {
  const field = () => textbox("Instructions for agents");
  const saved = async () => (await load()).space.settings.agentInstructions;

  it("are saved when someone is done with them, and can be removed", async () => {
    await open("agents");
    fillIn("Instructions for agents", "Run the tests.\n\nAsk before you deploy.");
    await screen.findByText("Saved the instructions for agents in “Garden”");
    expect(await saved()).toBe("Run the tests.\n\nAsk before you deploy.");
    fillIn("Instructions for agents", "");
    await undo("Removed the instructions for agents in “Garden”");
    await waitFor(() => expect(field().value).toBe("Run the tests.\n\nAsk before you deploy."));
  });

  it("stay on the page when they can't be saved, and are tried again", async () => {
    await open("agents");
    server.answerInstead = (request) =>
      request.startsWith("PATCH")
        ? Response.json({ error: "The disk is full" }, { status: 500 })
        : undefined;
    fillIn("Instructions for agents", "Run the tests.");
    await screen.findByText("The disk is full");
    expect(field().value).toBe("Run the tests.");

    server.answerInstead = null;
    field().focus();
    field().blur();
    await screen.findByText("Saved the instructions for agents in “Garden”");
    expect(screen.queryByText("The disk is full")).toBeNull();
    expect(await saved()).toBe("Run the tests.");
  });
});

describe("Space agent permission levels", () => {
  it("switches between Change things, Look and ask before changing, and Nothing with Undo", async () => {
    await open("modules");
    const group = screen.getByRole("group", { name: "Agents in Garden" });
    const changeRadio = within(group).getByRole<HTMLInputElement>("radio", {
      name: "Change things",
    });
    const askRadio = within(group).getByRole<HTMLInputElement>("radio", {
      name: "Look, and ask before changing",
    });
    const noneRadio = within(group).getByRole<HTMLInputElement>("radio", { name: "Nothing" });

    expect(changeRadio.checked).toBe(true);
    expect(screen.getByText(/Nothing: agents can't read or change this Space\./)).toBeTruthy();

    fireEvent.click(askRadio);
    await screen.findByText("Set Agents in “Garden” to “Look, and ask before changing”");
    await waitFor(() => expect(askRadio.checked).toBe(true));

    fireEvent.click(noneRadio);
    await screen.findByText("Turned off Agents in “Garden”");
    await waitFor(() => expect(noneRadio.checked).toBe(true));

    await undo("Turned off Agents in “Garden”");
    await waitFor(() => expect(askRadio.checked).toBe(true));
  });
});
