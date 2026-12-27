import type { Item } from "@b4work/contracts";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { button, click, textbox, undo } from "./openPanel.tsx";
import { inPanel, message, openWork, panel, switchOnT3 } from "./openWork.tsx";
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
  resetItemMutationStateForTests();
});

const QUESTION = "How many?";
const ANSWERS = ["Two (Recommended)", "Three"];
const REPLY = 'Reply to "Buy ovens"';
const TWO = 'Two, recommended: "Buy ovens"';
const ANSWERED_TWO = 'Answered "Two" on "Buy ovens"';
const SENT = 'Sent to the agent that works on "Buy ovens"';

const row = (title: string) =>
  within(screen.getByRole("button", { name: title }).closest(".group") as HTMLElement);
const commentsOf = async ({ id }: Item) =>
  (await api.getItem(id)).comments?.map(({ body }) => body);

const waitForSent = (messages: string[][]) =>
  waitFor(() => expect(bakery.sent()).toEqual(messages));

/** An item with a question from the agent that works on it. */
async function addAsked(title = "Buy ovens", answers = ANSWERS) {
  const { item, chatId } = await bakery.addStarted(title);
  await bakery.ask(item, chatId, QUESTION, answers);
  return { item: await bakery.saved(item), chatId };
}

describe("the answers that an agent suggests", () => {
  it("are given with a click", async () => {
    const { item } = await addAsked();
    await openWork();
    await screen.findByText(QUESTION);
    expect(button(TWO).textContent).toBe("TwoRecommended");
    let letThrough = () => {};
    const held = new Promise<undefined>((resolve) => {
      letThrough = () => resolve(undefined);
    });
    server.answerInstead = (request) => (request.endsWith("/reply") ? held : undefined);
    click('Three: "Buy ovens"');
    await waitFor(() => expect(button(TWO).disabled).toBe(true));
    letThrough();
    await message('Answered "Three" on "Buy ovens"');
    await waitForSent([["chat-1", "Three"]]);
    expect(await commentsOf(item)).toContain("Three");
    await screen.findByRole("button", { name: 'Take back "Buy ovens"' });
    expect(screen.queryByRole("button", { name: /^Three/ })).toBeNull();
  });

  it("leave room for others", async () => {
    await addAsked();
    await openWork();
    await screen.findByText(QUESTION);
    click(REPLY);
    fireEvent.change(textbox(REPLY), { target: { value: "None" } });
    click("Reply to the agent");
    await message(SENT);
    expect(bakery.sent()).toEqual([["chat-1", "None"]]);
  });

  it("are in the panel too, and leave alone what someone has written there", async () => {
    const { item } = await addAsked();
    await openWork(item);
    await screen.findByRole("textbox", { name: REPLY });
    fireEvent.change(textbox(REPLY), { target: { value: "Two, but" } });
    fireEvent.click(await inPanel("Two, recommended"));
    await message(ANSWERED_TWO);
    await waitForSent([["chat-1", "Two"]]);
    const box = await screen.findByRole("textbox", { name: "Write to the agent" });
    expect((box as HTMLTextAreaElement).value).toBe("Two, but");
    expect(panel().queryByRole("button", { name: "Three" })).toBeNull();
  });

  it("are only for the question that they came with", async () => {
    const { item, chatId } = await addAsked();
    const { refresh } = await openWork();
    await screen.findByText(QUESTION);
    // Nobody has told this window yet that the agent resumed and asked something else
    await bakery.takeOn(item, chatId);
    await bakery.ask(item, chatId, "Shall I cancel them all?");
    click(TWO);
    await screen.findByRole("alert");
    expect(bakery.sent()).toEqual([]);
    await refresh();
    await screen.findByText("Shall I cancel them all?");
    expect(screen.queryByRole("button", { name: /^Two/ })).toBeNull();
    button(REPLY);
  });

  it("keep two consecutive questions in Needs me, answer them one by one, and undo cleanly (#61)", async () => {
    const { item, chatId } = await bakery.addStarted("Prune the roses");
    await bakery.ask(item, chatId, "Cut them back to knee height?", ["Yes (Recommended)", "No"]);
    await bakery.ask(item, chatId, "And the climbing rose on the shed?");

    await openWork();
    await screen.findByText("Cut them back to knee height?");
    expect(screen.getByText("And the climbing rose on the shed?")).toBeTruthy();

    const yesBtnName = 'Yes, recommended: "Cut them back to knee height?" — "Prune the roses"';
    const noBtnName = 'No: "Cut them back to knee height?" — "Prune the roses"';
    expect(button(yesBtnName).textContent).toBe("YesRecommended");
    expect(button(noBtnName)).toBeTruthy();

    // Clicking Yes answers Q1, leaves Q2 visible in Needs me, and sends nothing to T3 yet
    click(yesBtnName);
    await message('Answered "Yes" on "Prune the roses". 1 question left');
    expect(server.t3.sent).toEqual([]);
    await waitFor(() => expect(screen.queryByText("Cut them back to knee height?")).toBeNull());
    expect(screen.getByText("And the climbing rose on the shed?")).toBeTruthy();

    // Undo restores both questions and Q1's suggested answer buttons
    await undo('Answered "Yes" on "Prune the roses". 1 question left');
    await screen.findByText("Cut them back to knee height?");
    expect(screen.getByText("And the climbing rose on the shed?")).toBeTruthy();
    expect(button(yesBtnName)).toBeTruthy();

    // Re-answer Q1, then reply to Q2 -> sends both answers to T3 and hands back to the agent
    click(yesBtnName);
    await message('Answered "Yes" on "Prune the roses". 1 question left');
    await waitFor(() => expect(screen.queryByText("Cut them back to knee height?")).toBeNull());

    click('Reply to "Prune the roses"');
    fireEvent.change(textbox('Reply to "Prune the roses"'), {
      target: { value: "Leave it alone" },
    });
    click("Reply to the agent");
    await message('Sent to the agent that works on "Prune the roses"');
    await waitFor(() => expect(server.t3.sent).toHaveLength(1));
    expect(server.t3.sent[0]?.chatId).toBe("chat-1");
    expect(server.t3.sent[0]?.message).toContain(
      "> Cut them back to knee height?\n\nYes\n\n> And the climbing rose on the shed?\n\nLeave it alone",
    );
    await screen.findByRole("button", { name: 'Take back "Prune the roses"' });
  });

  it("shows multiple consecutive questions with per-question buttons in the open item panel too (#61)", async () => {
    const { item, chatId } = await bakery.addStarted("Prune the roses");
    await bakery.ask(item, chatId, "Cut them back to knee height?", ["Yes (Recommended)", "No"]);
    await bakery.ask(item, chatId, "And the climbing rose on the shed?", ["Trim it", "Leave it"]);

    await openWork(await bakery.saved(item));
    const openList = await within(panel().getByRole("list", { name: "Open questions" })).findByText(
      "Cut them back to knee height?",
    );
    expect(openList).toBeTruthy();
    expect(
      panel().getByRole("button", { name: 'Yes, recommended: "Cut them back to knee height?"' }),
    ).toBeTruthy();
    expect(
      panel().getByRole("button", { name: 'Leave it: "And the climbing rose on the shed?"' }),
    ).toBeTruthy();

    // Answer Q2 first from the panel -> Q1 stays with its buttons
    fireEvent.click(
      panel().getByRole("button", { name: 'Leave it: "And the climbing rose on the shed?"' }),
    );
    await message('Answered "Leave it" on "Prune the roses". 1 question left');
    await waitFor(() => expect(panel().queryByRole("list", { name: "Open questions" })).toBeNull());
    // Now single-question buttons for Q1 show directly in the panel
    fireEvent.click(await inPanel("Yes, recommended"));
    await message('Answered "Yes" on "Prune the roses"');
    await waitFor(() => expect(server.t3.sent).toHaveLength(1));
    expect(server.t3.sent[0]?.chatId).toBe("chat-1");
    expect(server.t3.sent[0]?.message).toContain(
      "> And the climbing rose on the shed?\n\nLeave it\n\n> Cut them back to knee height?\n\nYes",
    );
  });

  it("lets a free-form reply answer all open questions at once and keeps non-T3 toasts honest (#61)", async () => {
    const item = await bakery.addItem("Prune the roses", { waitingOn: "agent" });
    await server.asAgent("codex", "POST", "/api/commands/agents.ask_human", {
      itemId: item.id,
      question: "Cut them back to knee height?",
      answers: ["Yes (Recommended)", "No"],
    });
    await server.asAgent("codex", "POST", "/api/commands/agents.ask_human", {
      itemId: item.id,
      question: "And the climbing rose on the shed?",
    });

    await openWork();
    await screen.findByText("Cut them back to knee height?");
    expect(screen.getByText("And the climbing rose on the shed?")).toBeTruthy();

    // Typing a free-form Reply answers both at once and hands back to Codex
    click('Reply to "Prune the roses"');
    fireEvent.change(textbox('Reply to "Prune the roses"'), {
      target: { value: "Yes to knee height, leave the climbing rose" },
    });
    click("Reply to the agent");
    await undo("Answered. Tell Codex to go on");
    await screen.findByText("Cut them back to knee height?");
    expect(screen.getByText("And the climbing rose on the shed?")).toBeTruthy();

    // Answering Q1 first does NOT tell the user to ping Codex yet; answering Q2 does
    click('Yes, recommended: "Cut them back to knee height?" — "Prune the roses"');
    await message('Answered "Yes" on "Prune the roses". 1 question left');
    expect(screen.queryByText(/Tell Codex to go on/)).toBeNull();
    click('Reply to "Prune the roses"');
    fireEvent.change(textbox('Reply to "Prune the roses"'), {
      target: { value: "Leave the climbing rose" },
    });
    click("Reply to the agent");
    await message("Answered. Tell Codex to go on");
  });

  it("can be taken back for a moment", async () => {
    server.letUndoFor(60_000);
    const { item } = await addAsked();
    await openWork();
    await screen.findByText(QUESTION);
    click(TWO);
    await undo(ANSWERED_TWO);
    await screen.findByText(QUESTION);
    click('Three: "Buy ovens"');
    await message('Answered "Three" on "Buy ovens"');
    expect(bakery.sent()).toEqual([]);
    // Shows what the agent would have got by then
    await api.replyToItem(item.id, { body: "By Friday", handback: "agent" });
    expect(bakery.sent()).toEqual([
      ["chat-1", "Three"],
      ["chat-1", "By Friday"],
    ]);
  });

  it("can't be taken back once the agent has them", async () => {
    await addAsked();
    await openWork();
    await screen.findByText(QUESTION);
    click(TWO);
    await message(ANSWERED_TWO);
    await waitForSent([["chat-1", "Two"]]);
    await undo(ANSWERED_TWO);
    const said = await message(/^The agent that works on "Buy ovens" has your reply already/);
    expect(said.role).toBe("alert");
    button('Take back "Buy ovens"');
  });

  it("can be taken back from an agent that isn't in T3 Code", async () => {
    const item = await bakery.addItem("Buy ovens", { waitingOn: "agent" });
    await server.asAgent("codex", "POST", "/api/commands/agents.ask_human", {
      itemId: item.id,
      question: QUESTION,
      answers: ANSWERS,
    });
    await openWork();
    await screen.findByText(QUESTION);
    click(TWO);
    await undo("Answered. Tell Codex to go on");
    await screen.findByRole("button", { name: TWO });
  });

  it("don't answer the next question with a double click", async () => {
    await addAsked("Bake");
    await addAsked("Buy ovens");
    await openWork();
    await screen.findAllByText(QUESTION);
    fireEvent.click(button(TWO), { detail: 1 });
    await message(ANSWERED_TWO);
    await waitFor(() => expect(screen.getAllByText(QUESTION)).toHaveLength(1));
    fireEvent.click(button('Three: "Bake"'), { detail: 2 });
    fireEvent.click(button('Two, recommended: "Bake"'), { detail: 1 });
    await message('Answered "Two" on "Bake"');
    await waitForSent([
      ["chat-2", "Two"],
      ["chat-1", "Two"],
    ]);
  });
});

describe("what an agent hands in", () => {
  const PULL_REQUEST = { url: "https://github.com/acme/shop/pull/7" };
  const LOOKS_GOOD = 'Looks good: "Buy ovens"';
  const CHANGES = 'Ask for changes: "Buy ovens"';

  async function addHandedIn(links: Array<{ url: string; title?: string }> = [PULL_REQUEST]) {
    const { item, chatId } = await bakery.addStarted("Buy ovens");
    await bakery.handIn(item, chatId, "Ordered two", { addLinks: links });
    return { item: await bakery.saved(item), chatId };
  }

  it("is done once someone says that it looks good", async () => {
    const { item } = await addHandedIn();
    await openWork();
    await screen.findByText("Ready to check: Ordered two");
    click(LOOKS_GOOD);
    await message('Completed "Buy ovens"');
    expect(await bakery.saved(item)).toMatchObject({ completedAt: expect.any(String) });
    expect(bakery.sent(), "nothing is left to do for the agent").toEqual([]);
  });

  it("goes back to the same chat when something should change", async () => {
    await addHandedIn();
    await openWork();
    await screen.findByText("Ready to check: Ordered two");
    click(CHANGES);
    expect(textbox(REPLY).placeholder).toMatch(/^Say what to change/);
    fireEvent.change(textbox(REPLY), { target: { value: "One is enough" } });
    click("Reply to the agent");
    await message(SENT);
    expect(bakery.sent()).toEqual([["chat-1", "One is enough"]]);
  });

  it("can be accepted in the panel", async () => {
    const { item } = await addHandedIn();
    await openWork(item);
    expect(
      (await screen.findByRole("textbox", { name: REPLY })).getAttribute("placeholder"),
    ).toMatch(/^Say what to change/);
    fireEvent.click(await inPanel("Looks good"));
    await message('Completed "Buy ovens"');
    await waitFor(() => expect(panel().queryByRole("button", { name: "Looks good" })).toBeNull());
  });

  it("leads to the result", async () => {
    await addHandedIn([
      PULL_REQUEST,
      { url: "https://git.example.com/alex/shop/pulls/9" },
      { url: "https://example.com/offers/two-ovens", title: "The offer" },
      { url: "https://example.com/a/list/of/ovens" },
      { url: "https://example.com/more" },
    ]);
    await openWork();
    await screen.findByText("Ready to check: Ordered two");
    const links = row("Buy ovens").getAllByRole<HTMLAnchorElement>("link");
    expect(links.map(({ textContent }) => textContent)).toEqual([
      "Pull request 7",
      "Pull request 9",
      "The offer",
    ]);
    expect(links[0]?.href).toBe(PULL_REQUEST.url);
    expect(row("Buy ovens").getByRole("button", { name: 'Open in T3: "Buy ovens"' })).toBeTruthy();
  });

  it("leads to where its agent works, if that is an address", async () => {
    const { item, chatId } = await addHandedIn();
    const { refresh } = await openWork();
    await screen.findByText("Ready to check: Ordered two");
    const says = async (agentRef: string, details: string) => {
      await bakery.handIn(item, chatId, "Ordered two", { agentRef });
      await refresh();
      await waitFor(() =>
        expect(row("Buy ovens").getByText(/Today, /).textContent).toMatch(details),
      );
    };
    await says("https://", "https:// · Pull request 7 · Today");
    await says(PULL_REQUEST.url, "Pull request 7 · Today");
    expect(row("Buy ovens").getByRole("button", { name: 'Open in T3: "Buy ovens"' })).toBeTruthy();
  });
});
