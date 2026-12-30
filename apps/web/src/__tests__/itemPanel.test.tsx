import type { Item } from "@b4work/contracts";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { TODAY } from "./fixtures.tsx";
import {
  button,
  choices,
  choose,
  click,
  openPanel,
  pickAction,
  showPanel,
  textbox,
  undo,
} from "./openPanel.tsx";
import { type RealServer, startServer } from "./realServer.ts";

let server: RealServer;
const writeText = vi.fn(async (_text: string) => {});

beforeEach(async () => {
  server = await startServer();
  window.localStorage.setItem("b4-edit-markdown", "true"); // A plain text box is easier to fill in
  writeText.mockReset();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

afterEach(async () => {
  cleanup();
  await server.stop();
  vi.restoreAllMocks();
  resetItemMutationStateForTests();
});

const addItem = async (title: string, more: Partial<Parameters<typeof api.createItem>[0]> = {}) =>
  (await api.createItem({ title, type: "task", ...more })).item;
const addSpace = async (name: string) =>
  (await api.createSpace({ name, template: "project" })).space;
const saved = async ({ id }: Pick<Item, "id">) => (await api.getItem(id)).item;

const panel = () => screen.queryByRole("complementary", { name: "Item" });
const title = () => textbox("Item title");
/** Holds back the answers to some requests until someone calls it. */
function holdBack(start: string): () => void {
  let letThrough = () => {};
  const held = new Promise<undefined>((resolve) => {
    letThrough = () => resolve(undefined);
  });
  server.answerInstead = (request) => (request.startsWith(start) ? held : undefined);
  return letThrough;
}
const press = (key: string, on: Element | Window = window) => fireEvent.keyDown(on, { key });
const rename = (value: string) => {
  title().focus();
  fireEvent.change(title(), { target: { value } });
};
const notes = () => textbox("Notes, as Markdown");
const write = (value: string) => fireEvent.change(notes(), { target: { value } });
const dialog = (name: string) => within(screen.getByRole("dialog", { name }));

describe("the item panel", () => {
  it("has the way out ready while the item still loads", async () => {
    const item = await addItem("Buy ovens");
    const answer = holdBack("GET /api/items");
    showPanel(item.id);
    await screen.findByText("Loading…");
    expect(button("Close the item")).toBeTruthy();
    answer();
    await waitFor(() => expect(title().value).toBe("Buy ovens"));
  });

  it("closes with Escape, unless that ends something smaller", async () => {
    await openPanel((await addItem("Buy ovens")).id);
    rename("Buy two ov");
    press("Escape", title());
    expect(title().value).toBe("Buy ovens");
    expect(document.activeElement).not.toBe(title());

    click("More actions");
    press("Escape", document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    click("Add link");
    press("Escape", textbox("Address"));
    expect(screen.queryByRole("textbox", { name: "Address" })).toBeNull();
    expect(panel()).not.toBeNull();

    press("Escape");
    expect(panel()).toBeNull();
  });

  it("focuses and closes on Escape even when a background Page has an editor FindBar open", async () => {
    const bgFindBar = document.createElement("div");
    bgFindBar.setAttribute("data-find-bar", "editor");
    document.body.appendChild(bgFindBar);
    try {
      await openPanel((await addItem("Buy ovens")).id);
      expect(document.activeElement).toBe(panel());

      press("Escape");
      expect(panel()).toBeNull();
    } finally {
      bgFindBar.remove();
    }
  });

  it("offers to restore an item that is gone", async () => {
    const space = await addSpace("Bakery");
    const item = await addItem("Buy ovens", { spaceId: space.id });
    const { refresh } = await openPanel(item.id);
    await api.deleteItem(item.id);
    await refresh();
    await screen.findByText("“Buy ovens” is in the trash.");
    click("Restore");
    await waitFor(() => expect(title().value).toBe("Buy ovens"));
    await undo('Restored "Buy ovens"');
    await screen.findByText("“Buy ovens” is in the trash.");

    await api.deleteSpace(space.id);
    await refresh();
    await screen.findByText("To get it back, restore its Space first.");
    expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
  });

  it("says when there is no such item, also for a link that is cut off", async () => {
    for (const id of ["00000000-0000-4000-8000-000000000000", "abc"]) {
      showPanel(id);
      await screen.findByText("There is no such item.");
      expect(button("Close the item")).toBeTruthy();
      cleanup();
    }
  });

  it("keeps what it shows when B4Work can't load it again", async () => {
    const item = await addItem("Buy ovens");
    const { refresh } = await openPanel(item.id);
    server.answerInstead = (request) =>
      request.startsWith("GET /api/items")
        ? Response.json({ error: "The disk is full." }, { status: 500 })
        : undefined;
    await refresh();
    expect(title().value).toBe("Buy ovens");
    cleanup();

    showPanel(item.id);
    await screen.findByText("The disk is full.");
    server.answerInstead = null;
    click("Try again");
    await waitFor(() => expect(title().value).toBe("Buy ovens"));
  });
});

describe("the title of an item", () => {
  it("saves once someone is done with it, and never stays empty", async () => {
    const item = await addItem("Buy ovens");
    const { refresh } = await openPanel(item.id);
    rename("Buy two\novens");
    expect(title().value).toBe("Buy two ovens");
    expect(await saved(item)).toMatchObject({ title: "Buy ovens" });
    press("Enter", title());
    expect(document.activeElement).not.toBe(title());
    await waitFor(async () => expect((await saved(item)).title).toBe("Buy two ovens"));

    rename("  ");
    title().blur();
    await waitFor(() => expect(title().value).toBe("Buy two ovens"));

    await server.asAgent("codex", "POST", "/api/commands/items.update", {
      id: item.id,
      title: "Buy three ovens",
    });
    await refresh();
    await waitFor(() => expect(title().value).toBe("Buy three ovens"));
  });
});

describe("the notes of an item", () => {
  const open = async (description: string) => {
    const item = await addItem("Buy ovens", { description });
    await openPanel(item.id);
    click(description ? "Edit notes" : "Add notes");
    await screen.findByRole("textbox", { name: "Notes, as Markdown" });
    return item;
  };
  const asCodex = (item: Item, description: string) =>
    server.asAgent("codex", "POST", "/api/commands/items.update", { id: item.id, description });

  it("save by themselves", async () => {
    const item = await open("");
    const answer = holdBack("PATCH");
    write("Two of them");
    await screen.findByText("Saving…");
    answer();
    await waitFor(async () => expect((await saved(item)).description).toBe("Two of them"));
    await waitFor(() => expect(screen.queryByText("Saving…")).toBeNull());
  });

  it("bring together what someone and an agent write at the same time", async () => {
    const item = await open("Two of them\n\nFrom the mill");
    write("Two of them\n\nFrom the new mill");
    await asCodex(item, "Three of them\n\nFrom the mill");
    const both = "Three of them\n\nFrom the new mill";
    await waitFor(() => expect(notes().value).toBe(both));
    await waitFor(async () => expect((await saved(item)).description).toBe(both));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ask which lines to keep when both have changed the same ones", async () => {
    const item = await open("Two of them");
    write("Four of them");
    await asCodex(item, "Three of them");
    const problem = await screen.findByRole("alert");
    await waitFor(() =>
      expect(problem.textContent).toContain("Codex has changed the same lines as you."),
    );
    click("Choose...");
    const choice = dialog("Which lines do you want to keep?");
    choice.getByText(
      "The others stay in the history of this item, so you can still get them back.",
    );
    expect(choice.getByRole("region", { name: "Codex wrote" }).textContent).toContain(
      "Three of them",
    );
    fireEvent.click(choice.getByRole("button", { name: "Keep mine" }));
    await waitFor(async () => expect((await saved(item)).description).toBe("Four of them"));
    expect(screen.queryByRole("alert")).toBeNull();

    click("Show history");
    await waitFor(() =>
      expect(screen.getAllByRole("listitem").map(({ textContent }) => textContent)).toContain(
        "Notes: Three of them → Four of them",
      ),
    );
  });

  it("stay when they can't be saved, also after the panel is closed", async () => {
    const item = await open("");
    server.answerInstead = (request) =>
      request.startsWith("PATCH")
        ? Response.json({ error: "The disk is full." }, { status: 500 })
        : undefined;
    write("Two of them");
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Not saved. The disk is full.",
    );
    click("Close the item");
    await screen.findByText("Could not save “Buy ovens”. The disk is full.");
    click("Open the first item");
    await screen.findByText("Two of them");

    server.answerInstead = null;
    fireEvent.click(within(await screen.findByRole("alert")).getByRole("button"));
    await waitFor(async () => expect((await saved(item)).description).toBe("Two of them"));
  });
});

describe("the top of the item panel", () => {
  it("leads to the Space, starts the focus timer, and keeps the item in the sidebar", async () => {
    const space = await addSpace("Bakery");
    const item = await addItem("Buy ovens", { spaceId: space.id });
    const { refresh } = await openPanel(item.id);
    expect(screen.getByRole("link", { name: "Bakery" }).getAttribute("href")).toMatch(
      /^\/s\/bakery/,
    );

    click("Keep in the sidebar");
    await waitFor(async () =>
      expect((await api.getBootstrap(TODAY)).pins).toMatchObject([{ title: "Buy ovens" }]),
    );
    click("Focus for 25 minutes");
    await waitFor(() => expect(button("Focus for 25 minutes").disabled).toBe(true));
    await screen.findByText("The focus timer is running for this.");

    const { activeFocusSession: timer } = await api.getBootstrap(TODAY);
    expect(timer).toMatchObject({ itemId: item.id, plannedMinutes: 25 });
    await api.completeFocus(timer?.id ?? "", { actualMinutes: 20 });
    await refresh();
    await screen.findByText("Focused for 20m in 1 session");
  });

  it("only offers what the Space of the item uses", async () => {
    const space = await addSpace("Bakery");
    const item = await addItem("Buy ovens", { spaceId: space.id });
    const { refresh } = await openPanel(item.id);
    expect(button("Hand off")).toBeTruthy();
    expect(choices("Waiting on")[1]).toContain("Agent");
    expect(button("Add page")).toBeTruthy();

    for (const id of ["agents", "pages", "today"] as const) {
      await api.setModule(id, { globalMode: "disabled" });
    }
    await refresh();
    for (const name of ["Hand off", "Add page", "Focus for 25 minutes"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(choices("Waiting on")[1]).not.toContain("Agent");

    const notesSpace = await addSpace("Notes");
    for (const id of ["agents", "pages"] as const) {
      await api.setModule(id, { globalMode: "per_space" });
      await api.setModule(id, { spaceId: space.id, enabled: true });
      await api.setModule(id, { spaceId: notesSpace.id, enabled: false });
    }
    await refresh();
    expect(button("Hand off")).toBeTruthy();
    expect(button("Add page")).toBeTruthy();
    choose("Space", "Notes");
    await screen.findByText('Moved "Buy ovens" to Notes');
    await waitFor(() => expect(screen.queryByRole("button", { name: "Hand off" })).toBeNull());
    expect(screen.queryByRole("button", { name: "Add page" })).toBeNull();
  });
});

describe("the menu of an item", () => {
  it("duplicates it with what is on the screen, and opens the copy", async () => {
    const item = await addItem("Buy ovens");
    await addItem("Measure the kitchen", { parentId: item.id });
    await openPanel(item.id);
    rename("Buy two ovens");
    pickAction("Duplicate");
    await screen.findByText('Duplicated "Buy two ovens"');
    click("Open");
    await waitFor(() => expect(title().value).toBe("Buy two ovens (copy)"));
    await screen.findByText("Measure the kitchen");

    pickAction("Duplicate");
    await undo('Duplicated "Buy two ovens (copy)"');
    await waitFor(async () => expect((await api.listItems({ topLevelOnly: true })).total).toBe(2));
  });

  it("saves it as a template of its Space", async () => {
    const space = await addSpace("Bakery");
    const { label } = await api.createLabel({ spaceId: space.id, name: "big", color: "#10b981" });
    const item = await addItem("Buy ovens", {
      spaceId: space.id,
      description: "Two of them\n- [x] Measure door\n- [ ] Check power",
      priority: "high",
      labelIds: [label.id],
    });
    await addItem("Measure the kitchen", { spaceId: space.id, parentId: item.id });
    await openPanel(item.id);
    pickAction("Save as a template...");
    const form = dialog("Save as a template");
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Something big" } });
    fireEvent.click(form.getByRole("button", { name: "Save" }));
    await screen.findByText('Saved the template "Something big"');
    expect(screen.queryByRole("dialog")).toBeNull();
    const templates = async () =>
      (await api.getBootstrap(TODAY)).spaces[0]?.space.settings.itemTemplates;
    expect(await templates()).toMatchObject([
      {
        name: "Something big",
        title: "Buy ovens",
        description: "Two of them\n- [ ] Measure door\n- [ ] Check power",
        priority: "high",
        labelIds: [label.id],
        subtasks: ["Measure the kitchen"],
      },
    ]);
    await undo('Saved the template "Something big"');
    await waitFor(async () => expect((await templates()) ?? []).toEqual([]));
  });

  it("copies it for an agent, or as Markdown where agents are off", async () => {
    const space = await addSpace("Bakery");
    await api.updateSpace(space.id, { settings: { agentInstructions: "Ask before you buy" } });
    const item = await addItem("Buy ovens", { spaceId: space.id });
    const { refresh } = await openPanel(item.id);
    rename("Buy two ovens");
    pickAction("Copy as agent prompt");
    await screen.findByText("Copied the agent prompt");
    const prompt = writeText.mock.lastCall?.[0];
    expect(prompt).toContain("Buy two ovens");
    expect(prompt).toContain("Ask before you buy");
    expect(prompt).toContain("b4work_start_work");

    await api.setModule("agents", { globalMode: "disabled" });
    await refresh();
    pickAction("Copy as Markdown");
    await screen.findByText("Copied the item as Markdown");
    expect(writeText.mock.lastCall?.[0]).not.toMatch(/Ask before you buy|b4work_/);

    pickAction("Copy the ID");
    await screen.findByText("Copied the ID");
    expect(writeText).toHaveBeenLastCalledWith(item.id);
  });

  it("archives it, and says so until someone restores it", async () => {
    const item = await addItem("Buy ovens", { scheduledFor: TODAY });
    await openPanel(item.id);
    pickAction("Archive");
    await screen.findByText('Archived "Buy ovens"');
    await screen.findByText(/^Archived on Tue, Dec 22\. It doesn't show in lists/);
    for (const name of ["Hand off", "Keep in the sidebar", "Today", 'Snooze "Buy ovens"']) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    click("Restore");
    await screen.findByText('Restored "Buy ovens"');
    await waitFor(() => expect(screen.queryByText(/^Archived on/)).toBeNull());
    expect((await saved(item)).archivedAt).toBeNull();
  });

  it("deletes it with everything that someone has just written", async () => {
    const item = await addItem("Buy ovens");
    await addItem("Measure the kitchen", { parentId: item.id });
    await openPanel(item.id);
    click("Add notes");
    await screen.findByRole("textbox", { name: "Notes, as Markdown" });
    write("Two of them");
    pickAction("Delete");
    await waitFor(() => expect(panel()).toBeNull());
    await undo('Deleted "Buy ovens" and 1 subtask');
    await waitFor(async () => expect((await saved(item)).description).toBe("Two of them"));
  });

  it("doesn't close another item that someone has opened meanwhile", async () => {
    const item = await addItem("Buy ovens");
    const part = await addItem("Measure the kitchen", { parentId: item.id });
    const answer = holdBack("DELETE");
    await openPanel(part.id);
    pickAction("Delete");
    click("Part of Buy ovens");
    await waitFor(() => expect(title().value).toBe("Buy ovens"));
    answer();
    await screen.findByText('Deleted "Measure the kitchen"');
    expect(title().value).toBe("Buy ovens");
  });
});

describe("handing an item to an agent", () => {
  const open = async () => {
    const space = await addSpace("Bakery");
    const parent = await addItem("Open the bakery", { spaceId: space.id });
    const item = await addItem("Buy ovens", {
      spaceId: space.id,
      parentId: parent.id,
      agentRef: "codex",
    });
    await openPanel(item.id);
    click("Hand off");
    return { item, statuses: (await api.getBootstrap(TODAY)).spaces[0]?.statuses ?? [] };
  };
  const form = () => dialog("Hand off to an agent");
  const say = (what: string) =>
    fireEvent.change(form().getByLabelText("What should it do, and when is it done?"), {
      target: { value: what },
    });
  const send = () => form().getByRole<HTMLButtonElement>("button", { name: "Hand off" });

  it("tells it what to do, and copies the prompt", async () => {
    const { item, statuses } = await open();
    expect(form().getByLabelText<HTMLInputElement>("Which agent? (optional)").value).toBe("codex");
    expect(send().disabled).toBe(true);
    say("Find two that fit");
    fireEvent.click(form().getByRole("checkbox", { name: "Move it to In progress" }));
    fireEvent.click(send());
    await screen.findByText('Handed "Buy ovens" to an agent, and copied the prompt');
    expect(screen.queryByRole("dialog")).toBeNull();

    const started = statuses.find(({ group }) => group === "in_progress");
    expect(await saved(item)).toMatchObject({
      waitingOn: "agent",
      waitingNote: "Find two that fit",
      agentRef: "codex",
      statusId: started?.id,
    });
    const prompt = writeText.mock.lastCall?.[0];
    expect(prompt).toContain("Open the bakery");
    expect(prompt).toContain("Find two that fit");
    await waitFor(() => expect(choices("Waiting on")[0]).toBe("Agent"));
    expect(textbox("What for").value).toBe("Find two that fit");

    await undo(/^Handed "Buy ovens" to an agent/);
    await waitFor(() => expect(choices("Waiting on")[0]).toBe("Nobody"));
    expect((await saved(item)).statusId).toBe(item.statusId);
  });

  it("offers to copy the prompt when the browser wants another click for it", async () => {
    await open();
    say("Find two that fit");
    writeText.mockRejectedValueOnce(new DOMException("No click", "NotAllowedError"));
    fireEvent.click(send());
    await screen.findByText('Handed "Buy ovens" to an agent');
    click("Copy the prompt");
    await screen.findByText("Copied the prompt");
    expect(writeText.mock.lastCall?.[0]).toContain("Find two that fit");
  });

  it("stays open with what someone has written when it doesn't work", async () => {
    await open();
    server.answerInstead = (request) =>
      request.includes("/handoff")
        ? Response.json({ error: "Codex has just started on this." }, { status: 409 })
        : undefined;
    say("Find two that fit");
    fireEvent.click(send());
    expect((await form().findByRole("alert")).textContent).toBe("Codex has just started on this.");
    expect(screen.getAllByText("Codex has just started on this.")).toHaveLength(1);

    server.answerInstead = null;
    fireEvent.click(form().getByRole("checkbox", { name: /^Copy the prompt/ }));
    fireEvent.click(send());
    await screen.findByText('Handed "Buy ovens" to an agent');
    expect(writeText).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Copy the prompt" })).toBeNull();
  });

  it("shows a quiet notice when an agent has a waiting request for the open item (#267)", async () => {
    const space = await addSpace("Workshop");
    const item = await addItem("Pay the invoice", { spaceId: space.id });
    const { proposal } = (await server.asAgent("claude-code", "POST", "/api/proposals", {
      commandId: "items.update",
      title: "Add link B",
      spaceId: space.id,
      payload: {
        id: item.id,
        addLinks: [{ url: "https://example.com/b", title: "Link B" }],
      },
    })) as { proposal: { id: string } };

    const { refresh } = await openPanel(item.id);
    const notice = await screen.findByRole("note");
    expect(notice.textContent).toContain('Claude Code asks: "Add link B"');
    const look = within(notice).getByRole<HTMLAnchorElement>("link", { name: "Look at it" });
    expect(look.getAttribute("href")).toBe("/agents");

    // In per-Space mode, Look at it points to that Space's Agents tab instead of /agents
    await api.setModule("agents", { globalMode: "per_space" });
    await api.setModule("agents", { spaceId: space.id, enabled: true });
    await refresh();
    await waitFor(() =>
      expect(
        within(screen.getByRole("note"))
          .getByRole<HTMLAnchorElement>("link", { name: "Look at it" })
          .getAttribute("href"),
      ).toBe(`/s/${space.slug}?view=agents`),
    );

    await api.rejectProposal(proposal.id);
    await refresh();
    await waitFor(() => expect(screen.queryByRole("note")).toBeNull());
  });
});
