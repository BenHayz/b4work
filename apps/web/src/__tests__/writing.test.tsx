import type { Item } from "@b4work/contracts";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { button, click, textbox, undo } from "./openPanel.tsx";
import { message, openWork, panel, switchOnT3 } from "./openWork.tsx";
import { type RealServer, startServer } from "./realServer.ts";

let server: RealServer;
let bakery: Awaited<ReturnType<typeof switchOnT3>>;

beforeEach(async () => {
  server = await startServer();
  bakery = await switchOnT3(server);
});

afterEach(async () => {
  cleanup();
  await server.stop();
  vi.restoreAllMocks();
  resetItemMutationStateForTests();
});

const TO_AGENT = "Write to the agent";
const NOTE = "Write a comment";
const REPLY = 'Reply to "Buy ovens"';
const SENT = 'Sent to the agent that works on "Buy ovens"';

const write = (box: string, value: string) => fireEvent.change(textbox(box), { target: { value } });
const press = (box: string, key: "send" | "Escape") =>
  fireEvent.keyDown(textbox(box), key === "send" ? { key: "Enter", metaKey: true } : { key });
const commentsOf = async ({ id }: Item) =>
  (await api.getItem(id)).comments?.map(({ body }) => body);

/** Shows an item that an agent works on, once someone can write to it. */
async function openStarted() {
  const { item, chatId } = await bakery.addStarted("Buy ovens");
  const page = await openWork(item);
  await screen.findByRole("textbox", { name: TO_AGENT });
  return { item, chatId, ...page };
}

describe("what someone writes on an item with a chat", () => {
  it("goes to the agent that has the item, or stays a comment", async () => {
    const { item } = await openStarted();
    write(TO_AGENT, "Two are enough");
    click("Send to the agent");
    const said = await message(SENT);
    expect(said.queryByRole("button", { name: "Undo" }), "it has read it").toBeNull();
    expect(bakery.sent()).toEqual([["chat-1", "Two are enough"]]);
    expect(textbox(TO_AGENT).value).toBe("");

    write(TO_AGENT, "Ask Sam about the price");
    click("Only comment");
    await panel().findByText("Ask Sam about the price");
    expect(bakery.sent()).toHaveLength(1);
    expect(await bakery.saved(item)).toMatchObject({ waitingOn: "agent" });
  });

  it("waits while T3 Code is closed, and can be taken back until then", async () => {
    const { item } = await openStarted();
    server.t3.isOpen = false;
    write(TO_AGENT, "Two are enough");
    click("Send to the agent");
    await undo("T3 Code doesn't answer right now. The agent gets this once it does.");
    await waitFor(async () => expect(await commentsOf(item)).toHaveLength(1));
  });

  it("comes back when the agent can't get it", async () => {
    const { item } = await openStarted();
    server.t3.refusal = "T3 Code said: Answer them in T3 Code.";
    write(TO_AGENT, "Two are enough");
    click("Send to the agent");
    const said = await message(
      "Your reply didn't reach the agent. T3 Code said: Answer them in T3 Code.",
    );
    expect(said.role).toBe("alert");
    expect(said.queryByRole("button", { name: "Undo" }), "it is back already").toBeNull();
    await screen.findByRole("textbox", { name: REPLY });
    expect(await bakery.saved(item)).toMatchObject({ waitingOn: "me" });
  });

  it("comes back to the list too, with what someone has written since", async () => {
    const { item, chatId } = await bakery.addStarted("Buy ovens");
    await bakery.ask(item, chatId, "How many?");
    await openWork();
    await screen.findByText("How many?");
    server.t3.refusal = "T3 Code said: Answer them in T3 Code.";
    click(REPLY);
    write(REPLY, "Two");
    press(REPLY, "send");
    const row = async () => (await screen.findByRole("region", { name: "Needs me" })).textContent;
    await waitFor(async () => expect(await row()).toContain("Your reply didn't reach the agent."));
    expect(screen.queryByRole("textbox", { name: REPLY }), "all of it was sent").toBeNull();

    click(REPLY);
    write(REPLY, "Two");
    const letThrough = bakery.hold();
    press(REPLY, "send");
    write(REPLY, "Two\n\nAnd ask Sam about the price");
    letThrough();
    await waitFor(() => expect(textbox(REPLY).value).toBe("And ask Sam about the price"));
  });

  it("answers what the agent has asked", async () => {
    const { item, chatId } = await bakery.addStarted("Buy ovens");
    await bakery.ask(item, chatId, "How many?");
    await openWork();
    await screen.findByText("How many?");
    click(REPLY);
    write(REPLY, "Two");
    click("Reply to the agent");
    await screen.findByText(SENT);
    expect(bakery.sent()).toEqual([["chat-1", "Two"]]);
    await screen.findByRole("button", { name: 'Take back "Buy ovens"' });
  });

  it("can bring an agent back to what someone took over", async () => {
    const { item } = await bakery.addStarted("Buy ovens");
    await api.updateItem(item.id, { waitingOn: null });
    await openWork(await bakery.saved(item));
    await screen.findByRole("textbox", { name: NOTE });
    write(NOTE, "Now I have two");
    click("Comment");
    await panel().findByText("Now I have two");
    expect(bakery.sent()).toEqual([]);

    write(NOTE, "Find a third one");
    click("Send to the agent");
    await screen.findByText(SENT);
    expect(await bakery.saved(item)).toMatchObject({ waitingOn: "agent" });
    expect(bakery.sent()).toEqual([["chat-1", "Find a third one"]]);
  });

  it("only becomes a comment where no agent can get it", async () => {
    const { item, refresh } = await openStarted();
    const onlyComments = async () => {
      await refresh();
      await screen.findByRole("textbox", { name: NOTE });
      expect(screen.queryByRole("button", { name: "Send to the agent" })).toBeNull();
    };
    const isBack = async () => {
      await api.updateItem(item.id, { waitingOn: "agent" });
      await refresh();
      await screen.findByRole("textbox", { name: TO_AGENT });
    };
    await api.updateItem(item.id, { completedAt: new Date().toISOString() });
    await onlyComments();
    await api.updateItem(item.id, { completedAt: null });
    await isBack();
    await api.updateItem(item.id, { archivedAt: new Date().toISOString() });
    await onlyComments();
    await api.updateItem(item.id, { archivedAt: null });
    await isBack();
    const bootstrap = await api.getBootstrap("2026-12-22");
    const entry = bootstrap.spaces.find(({ space }) => space.id === item.spaceId);
    const todoStatus = entry?.statuses.find((s) => s.group === "todo");
    const canceledStatus = entry?.statuses.find((s) => s.group === "canceled");
    if (!todoStatus || !canceledStatus) throw new Error("Missing statuses");
    await api.updateItem(item.id, { statusId: canceledStatus.id });
    await onlyComments();
    await api.updateItem(item.id, { statusId: todoStatus.id });
    await isBack();
    await api.setModule("agents", { globalMode: "disabled" });
    await onlyComments();
  });
});

describe("a text that isn't sent yet", () => {
  it("stays when sending it doesn't work", async () => {
    const { item, chatId } = await bakery.addStarted("Buy ovens");
    await bakery.ask(item, chatId, "How many?");
    await openWork();
    await screen.findByText("How many?");
    click(REPLY);
    write(REPLY, "Two");
    server.answerInstead = (request) =>
      request.endsWith("/reply")
        ? Response.json({ error: "The disk is full." }, { status: 500 })
        : undefined;
    press(REPLY, "send");
    await message("The disk is full.");
    expect(textbox(REPLY).value).toBe("Two");
    await waitFor(() => expect(button("Reply to the agent").disabled).toBe(false));
  });

  it("only goes out when someone means it", async () => {
    await openStarted();
    write(TO_AGENT, " \n");
    expect(button("Send to the agent").disabled, "only spaces").toBe(true);
    write(TO_AGENT, "Two are enough");
    const isNewLine = fireEvent.keyDown(textbox(TO_AGENT), { key: "Enter" });
    expect(isNewLine).toBe(true);
    press(TO_AGENT, "send");
    await message(SENT);
    expect(bakery.sent()).toEqual([["chat-1", "Two are enough"]]);
  });

  it("goes on after what is on its way", async () => {
    await openStarted();
    write(TO_AGENT, " Two are enough\n");
    const letThrough = bakery.hold();
    press(TO_AGENT, "send");
    press(TO_AGENT, "send");
    await waitFor(() => expect(button("Send to the agent").disabled).toBe(true));
    write(TO_AGENT, " Two are enough\n\nAnd ask Sam about the price");
    letThrough();
    await message(SENT);
    await waitFor(() => expect(textbox(TO_AGENT).value).toBe("And ask Sam about the price"));
    expect(screen.queryByRole("alert"), "the second time did nothing").toBeNull();
    press(TO_AGENT, "send");
    await waitFor(() => expect(textbox(TO_AGENT).value).toBe(""));
    expect(bakery.sent()).toEqual([
      ["chat-1", "Two are enough"],
      ["chat-1", "And ask Sam about the price"],
    ]);
  });

  it("goes on after an answer too, as a message to the agent that has it then", async () => {
    const { item, chatId } = await bakery.addStarted("Buy ovens");
    await bakery.ask(item, chatId, "How many?");
    await openWork(await bakery.saved(item));
    await screen.findByRole("textbox", { name: REPLY });
    write(REPLY, "Two");
    const letThrough = bakery.hold();
    press(REPLY, "send");
    write(REPLY, "Two\nAnd ask Sam about the price");
    letThrough();
    await screen.findByRole("textbox", { name: TO_AGENT });
    await waitFor(() => expect(textbox(TO_AGENT).value).toBe("And ask Sam about the price"));
    press(TO_AGENT, "send");
    await waitFor(() => expect(textbox(TO_AGENT).value).toBe(""));
    expect(bakery.sent()).toEqual([
      ["chat-1", "Two"],
      ["chat-1", "And ask Sam about the price"],
    ]);
  });

  it("stays as it is when someone changes what is on its way", async () => {
    await openStarted();
    write(TO_AGENT, "Two are enough");
    const letThrough = bakery.hold();
    press(TO_AGENT, "send");
    write(TO_AGENT, "Three are enough");
    letThrough();
    await message(SENT);
    expect(textbox(TO_AGENT).value).toBe("Three are enough");
  });

  it("is sent only once, also when someone leaves the item and comes back", async () => {
    const { item } = await openStarted();
    await bakery.addItem("Bake", { waitingOn: "agent" });
    write(TO_AGENT, "Two are enough");
    const letThrough = bakery.hold();
    press(TO_AGENT, "send");
    await waitFor(async () => expect(await commentsOf(item)).toHaveLength(2));
    click("Close the item");
    fireEvent.click(await screen.findByRole("button", { name: "Buy ovens" }));
    await waitFor(() => expect(textbox(TO_AGENT).value).toBe("Two are enough"));
    expect(button("Send to the agent").disabled).toBe(true);
    press(TO_AGENT, "send");
    letThrough();
    await message(SENT);
    await waitFor(() => expect(textbox(TO_AGENT).value).toBe(""));
    expect(bakery.sent()).toHaveLength(1);
  });

  it("is sent only once from its row and the panel together", async () => {
    const { item, chatId } = await bakery.addStarted("Buy ovens");
    await bakery.ask(item, chatId, "How many?");
    await openWork(await bakery.saved(item));
    click(REPLY);
    const boxes = screen.getAllByRole<HTMLTextAreaElement>("textbox", { name: REPLY });
    expect(boxes).toHaveLength(2);
    fireEvent.change(boxes[0] as Element, { target: { value: "Two" } });
    expect(boxes.map(({ value }) => value)).toEqual(["Two", "Two"]);
    const letThrough = bakery.hold();
    const send = () =>
      screen.getAllByRole<HTMLButtonElement>("button", { name: "Reply to the agent" });
    fireEvent.click(send()[0] as Element);
    await waitFor(() => expect(send().map(({ disabled }) => disabled)).toEqual([true, true]));
    letThrough();
    await message(SENT);
    expect(bakery.sent()).toEqual([["chat-1", "Two"]]);
  });

  it("is in the panel too, also once its row in the list is gone", async () => {
    const { item, chatId } = await bakery.addStarted("Buy ovens");
    await bakery.ask(item, chatId, "How many?");
    const { refresh } = await openWork();
    await screen.findByText("How many?");
    click(REPLY);
    write(REPLY, "Two, if they fit");
    await bakery.takeOn(item, chatId);
    await refresh();
    await waitFor(() => expect(screen.queryByRole("textbox", { name: REPLY })).toBeNull());
    click("Buy ovens");
    await waitFor(() => expect(textbox(TO_AGENT).value).toBe("Two, if they fit"));
  });

  it("can be put aside or thrown away", async () => {
    const { item, chatId } = await bakery.addStarted("Buy ovens");
    await bakery.ask(item, chatId, "How many?");
    await openWork();
    await screen.findByText("How many?");
    click(REPLY);
    write(REPLY, "Two");
    press(REPLY, "Escape");
    expect(screen.queryByRole("textbox", { name: REPLY })).toBeNull();
    click(REPLY);
    expect(textbox(REPLY).value).toBe("Two");
    click("Cancel");
    click(REPLY);
    expect(textbox(REPLY).value).toBe("");
  });

  describe("doesn't turn into something else by itself:", () => {
    const isAsked = (box: string, news: string, main: string) => {
      press(box, "send");
      expect(document.activeElement).toBe(button(main));
      within(textbox(box).form as HTMLElement).getByText(news);
    };
    const YOURS = "Something new waits for your answer. Check that your text fits.";

    it("a note into an answer", async () => {
      const { item, chatId, refresh } = await openStarted();
      await api.updateItem(item.id, { waitingOn: null });
      await refresh();
      await screen.findByRole("textbox", { name: NOTE });
      write(NOTE, "Sam said yes to the old list");
      await bakery.ask(item, chatId, "Shall I delete everything?");
      await refresh();
      await screen.findByRole("textbox", { name: REPLY });
      write(REPLY, "Sam said yes to the old list and the new one");
      isAsked(REPLY, YOURS, "Reply to the agent");
      click("Only comment");
      await waitFor(() => expect(textbox(REPLY).value).toBe(""));
      expect(screen.queryByText(YOURS)).toBeNull();
      expect(bakery.sent()).toEqual([]);

      // What someone writes from here on is an answer
      write(REPLY, "No");
      press(REPLY, "send");
      await message(SENT);
      expect(bakery.sent()).toEqual([["chat-1", "No"]]);
    });

    it("but it can when someone begins again", async () => {
      const { item, chatId, refresh } = await openStarted();
      write(TO_AGENT, "Hm");
      write(TO_AGENT, "");
      await bakery.ask(item, chatId, "How many?");
      await refresh();
      await screen.findByRole("textbox", { name: REPLY });
      write(REPLY, "Two");
      expect(screen.queryByText(YOURS)).toBeNull();
      press(REPLY, "send");
      await message(SENT);
    });

    it("an answer into one to another question", async () => {
      const { item, chatId } = await bakery.addStarted("Buy ovens");
      await bakery.ask(item, chatId, "Two?");
      const { refresh } = await openWork();
      await screen.findByText("Two?");
      click(REPLY);
      write(REPLY, "Yes");
      await bakery.ask(item, chatId, "Or shall I cancel them all?");
      await refresh();
      await screen.findByText("Or shall I cancel them all?");
      isAsked(REPLY, YOURS, "Reply to the agent");
      expect(bakery.sent()).toEqual([]);
      click("Reply to the agent");
      await message(SENT);
      expect(bakery.sent()).toEqual([["chat-1", "Yes"]]);
    });

    it("an answer into one to a question that nobody has seen yet", async () => {
      const { item, chatId } = await bakery.addStarted("Buy ovens");
      await bakery.ask(item, chatId, "Two?");
      await openWork();
      await screen.findByText("Two?");
      click(REPLY);
      write(REPLY, "Yes");
      await bakery.ask(item, chatId, "Or shall I cancel them all?");
      press(REPLY, "send");
      expect((await message(/^"Buy ovens" has changed since you read it\./)).role).toBe("alert");
      expect(bakery.sent()).toEqual([]);
      expect(textbox(REPLY).value).toBe("Yes");
    });

    it("a message to the agent into a comment", async () => {
      const { item, chatId, refresh } = await openStarted();
      write(TO_AGENT, "Make them blue");
      await bakery.handIn(item, chatId, "Opened a pull request", { needsReview: false });
      await refresh();
      await screen.findByRole("textbox", { name: NOTE });
      isAsked(NOTE, "Nobody waits for this anymore, so it becomes a comment.", "Comment");
      expect(await commentsOf(item)).not.toContain("Make them blue");
    });

    it("a note into a message", async () => {
      const { item, chatId, refresh } = await openStarted();
      await api.updateItem(item.id, { waitingOn: null });
      await refresh();
      await screen.findByRole("textbox", { name: NOTE });
      write(NOTE, "I do this by hand, because the agent got it wrong");
      await bakery.takeOn(item, chatId);
      await refresh();
      await screen.findByRole("textbox", { name: TO_AGENT });
      isAsked(TO_AGENT, "An agent has this now, and gets what you send.", "Send to the agent");
      expect(bakery.sent()).toEqual([]);
    });
  });
});
