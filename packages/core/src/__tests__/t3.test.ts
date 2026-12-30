import { readOpenQuestions, type T3Model } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport } from "../backup.ts";
import type { MutationOptions } from "../context.ts";
import { addEmail, returnSilentEmailItems, takeEmailAgentStarts } from "../email.ts";
import { getItemChats } from "../itemChats.ts";
import {
  countRecentAgentStarts,
  dropWaitingReplies,
  getReplyState,
  listItemsInChats,
  listWaitingReplies,
  pauseReply,
  putReplyBack,
  recordT3Start,
  refuseReply,
  resumeAllSoonReplies,
  resumeChatReplies,
  resumeInChat,
  returnFromChat,
  takeReply,
  type WaitingReply,
} from "../t3.ts";
import { getT3Memory, getT3Settings, rememberT3, updateT3Settings } from "../t3Settings.ts";

const MODEL: T3Model = { provider: "claudeAgent", model: "claude-opus-5-5", options: [] };
const SHOP = { id: "project-1", title: "Shop" };

describe("agents in T3 Code", () => {
  let now: string;
  let core: B4WorkCore;
  let spaceId: string;

  beforeEach(() => {
    now = "2026-12-22T10:00:00.000Z";
    core = new B4WorkCore(":memory:", { clock: () => new Date(now) });
    core.completeOnboarding({ presetId: "builder_pm" });
    spaceId = core.createSpace({ name: "Website" }).space.id;
    updateT3Settings(core, { enabled: true, model: MODEL });
  });

  afterEach(() => core.close());

  const wait = (minutes: number) => {
    now = new Date(Date.parse(now) + minutes * 60_000).toISOString();
  };
  const addItem = (title = "Fix the gate") => core.createItem({ spaceId, title });
  const get = (itemId: string) => {
    const item = core.getItem(itemId);
    if (!item) throw new Error("The item is gone");
    return item;
  };
  const chatOf = (itemId: string) => getItemChats(core, [get(itemId)]).get(itemId);
  const startChat = (itemId: string, chatId: string) =>
    recordT3Start(core, { itemId, chatId, project: SHOP });
  /** An agent that works in this chat, and whose tools know that. */
  const inChat = (chatId: string): MutationOptions => ({
    actor: { type: "agent", id: "claude-code" },
    threadId: `t3:${chatId}`,
  });
  /** Its tools only know that they were started once. */
  const without = (id: string): MutationOptions => ({
    actor: { type: "agent", id },
    threadId: "0d2f6c1e-5b43-4c5a-9d3c-2f5a1f0f7c11",
  });
  const codex = without("codex");
  const cancel = (itemId: string) => {
    const canceled = core.listStatuses(spaceId).find(({ group }) => group === "canceled");
    core.updateItem(itemId, { statusId: canceled?.id });
  };
  /** By chat, the items that B4Work looks after, and those that it gave back. */
  const watched = () =>
    Object.fromEntries(
      Array.from(listItemsInChats(core), ([chatId, items]) => [
        chatId,
        items.map(({ item, isReturned }) => (isReturned ? `${item.title}, returned` : item.title)),
      ]),
    );

  describe("the settings", () => {
    it("are off until the user switches it on, and remember since when", () => {
      const other = new B4WorkCore(":memory:", { clock: () => new Date(now) });
      expect(getT3Settings(other)).toMatchObject({ enabled: false, since: null, maxPerHour: 10 });
      expect(other.getBootstrap().t3).toBeNull();

      const since = now;
      expect(updateT3Settings(other, { enabled: true, model: MODEL })).toMatchObject({ since });
      expect(other.getBootstrap().t3).toEqual({
        chatItemIds: [],
        spaceIds: [],
        waitingReplyItemIds: [],
      });
      wait(5);
      expect(updateT3Settings(other, { maxPerHour: 3 })).toMatchObject({ since, maxPerHour: 3 });
      expect(updateT3Settings(other, { enabled: false })).toMatchObject({
        since: null,
        model: MODEL,
      });
      other.close();
    });

    it("are only for people, and stay on this computer", () => {
      expect(() => updateT3Settings(core, { maxPerHour: 100 }, inChat("1"))).toThrow(
        /Only a human/,
      );
      rememberT3(core, { environmentId: "this-computer" });
      const exported = JSON.stringify(buildWorkspaceJsonExport(core));
      expect(exported).not.toMatch(/claude-opus-5-5|this-computer/);
    });
  });

  describe("the chat of an item", () => {
    it("is the one that the user started", () => {
      const item = addItem();
      expect(chatOf(item.id)).toBeUndefined();
      const started = startChat(item.id, "chat-1");
      const status = core.listStatuses(spaceId).find(({ id }) => id === started.statusId);
      expect(status?.group).toBe("in_progress");
      expect(started).toMatchObject({ waitingOn: "agent", agentRef: null });
      expect(core.listItemComments(item.id)).toMatchObject([
        {
          kind: "handoff",
          body: "Started in T3 Code, in the project Shop.",
          threadId: "t3:chat-1",
        },
      ]);
      expect(chatOf(item.id)).toBe("chat-1");
      expect(getItemChats(core, [])).toEqual(new Map());
    });

    it("is what lists know about, as long as the item is open", () => {
      const [waits, taken, linked, canceled] = [
        addItem("Waits"),
        addItem("Taken over"),
        addItem("Linked"),
        addItem("Canceled"),
      ];
      addItem("Without an agent");
      for (const { id } of [waits, taken, canceled]) startChat(id, `chat-${id}`);
      core.updateItem(taken.id, { waitingOn: null });
      core.updateItem(linked.id, { agentRef: "t3code://threads/here/chat-4" });
      cancel(canceled.id);
      const listed = () => core.getBootstrap().t3?.chatItemIds.toSorted();
      expect(listed()).toEqual([waits.id, taken.id, linked.id].toSorted());
      core.updateItem(waits.id, { completedAt: now });
      core.updateItem(taken.id, { archivedAt: now });
      expect(listed()).toEqual([linked.id]);
      expect(chatOf(waits.id)).toBe(`chat-${waits.id}`);
    });

    it("is for its own agent, unless the user wants another one to do it", () => {
      const item = addItem();
      startChat(item.id, "chat-1");
      const take = (options: MutationOptions, takeover = false) =>
        core.startAgentWork({ itemId: item.id, takeover }, options).item;
      expect(() => take(inChat("chat-2"))).toThrow(/The user gave "Fix the gate" to another chat/);
      expect(take(inChat("chat-1")).agentRef).toBe("claude-code");
      expect(() => take(inChat("chat-2"))).toThrow(/Claude Code has been working on/);
      take(inChat("chat-2"), true);
      expect(chatOf(item.id)).toBe("chat-2");
      // The user can start over at any time
      startChat(item.id, "chat-3");
      expect(chatOf(item.id)).toBe("chat-3");
      expect(take(inChat("chat-3")).waitingOn).toBe("agent");
    });

    it("is also known when the agent began by itself, asks something or hands its work in", () => {
      const [begun, asked, done] = [addItem("Begun"), addItem("Asked"), addItem("Done")];
      core.startAgentWork({ itemId: begun.id }, inChat("chat-1"));
      core.askHuman({ itemId: asked.id, question: "Which color?" }, inChat("chat-2"));
      core.finishAgentWork({ itemId: done.id, summary: "Painted it" }, inChat("chat-3"));
      core.createItemComment({ itemId: done.id, body: "By the way", kind: "note" }, inChat("4"));
      expect([begun, asked, done].map(({ id }) => chatOf(id))).toEqual([
        "chat-1",
        "chat-2",
        "chat-3",
      ]);
    });

    it("is known when an agent in T3 Code logs an item waiting on the user, not for backlog items", () => {
      const needsMe = core.createItem(
        { spaceId, title: "Review PR 7", priority: "high", waitingOn: "me" },
        inChat("chat-1"),
      );
      const backlog = core.createItem({ spaceId, title: "Someday idea" }, inChat("chat-1"));
      expect(chatOf(needsMe.id)).toBe("chat-1");
      expect(chatOf(backlog.id)).toBeUndefined();
      expect(core.getBootstrap().t3?.chatItemIds).toEqual([needsMe.id]);

      // Replying goes back to the chat, and another agent outside T3 clears the link
      core.replyToItem({ itemId: needsMe.id, body: "Looks good", handback: "agent" });
      expect(listWaitingReplies(core).map(({ chatId }) => chatId)).toEqual(["chat-1"]);
      core.startAgentWork({ itemId: needsMe.id, takeover: true }, codex);
      expect(chatOf(needsMe.id)).toBeUndefined();
    });

    it("stays the one of the user when the agent there doesn't know its chat", () => {
      const item = addItem();
      startChat(item.id, "chat-1");
      core.startAgentWork({ itemId: item.id }, codex);
      expect(watched()).toEqual({ "chat-1": ["Fix the gate"] });
      core.askHuman({ itemId: item.id, question: "Which color?" }, codex);
      expect(chatOf(item.id)).toBe("chat-1");
      expect(watched()).toEqual({});

      // Until another one goes on with it somewhere else
      core.startAgentWork({ itemId: item.id, takeover: true }, without("claude-code"));
      expect(chatOf(item.id)).toBeUndefined();
      expect(watched()).toEqual({});
    });

    it("is gone when an agent outside T3 Code goes on with the item", () => {
      const [taken, given] = [addItem("Taken"), addItem("Given")];
      core.startAgentWork({ itemId: taken.id }, inChat("chat-1"));
      core.startAgentWork({ itemId: taken.id, takeover: true }, codex);
      startChat(given.id, "chat-2");
      core.startAgentWork({ itemId: given.id }, codex);
      core.handoffItemToAgent({ itemId: given.id, instructions: "Do it in the terminal" });
      const chats = () => [taken, given].map(({ id }) => chatOf(id));
      expect(chats()).toEqual([undefined, undefined]);
      core.startAgentWork({ itemId: given.id }, codex);
      expect(chats()).toEqual([undefined, undefined]);
      expect(watched()).toEqual({});
    });

    it("keeps agents away that can't be in there", () => {
      const item = addItem();
      startChat(item.id, "chat-1");
      const take = (options: MutationOptions) =>
        core.startAgentWork({ itemId: item.id }, options).item.waitingOn;
      core.startAgentWork({ itemId: item.id }, inChat("chat-1"));
      core.askHuman({ itemId: item.id, question: "Which color?" }, inChat("chat-1"));
      core.replyToItem({ itemId: item.id, body: "Blue", handback: "agent" });
      // The one in the chat knows where it is
      expect(() => take(codex)).toThrow(/The user gave "Fix the gate" to another chat/);
      expect(take(inChat("chat-1"))).toBe("agent");
    });

    it("can be a link that an agent left", () => {
      const item = addItem();
      const agentRef = "t3-thread://v2/c10cc038-fe4d/mcp:launch:41fe";
      core.startAgentWork({ itemId: item.id, agentRef }, codex);
      expect(chatOf(item.id)).toBe("mcp:launch:41fe");
      core.updateItem(item.id, { agentRef: "https://example.com/pull/12" });
      expect(chatOf(item.id)).toBeUndefined();
    });

    it("refuses to undo a T3 start so a running chat isn't orphaned", () => {
      const item = addItem();
      core.handoffItemToAgent(
        { itemId: item.id, instructions: "Started" },
        { batchId: "start", threadId: "t3:chat-1" },
      );
      expect(() => core.undoBatch("start")).toThrow(
        'An agent is already working on "Fix the gate" in T3 Code, so you can\'t take the start back. Stop it in T3 Code instead.',
      );
      // Undoing either the comment or item event directly is also refused
      const events = core.listEvents({ limit: 10 }).filter((ev) => ev.batchId === "start");
      expect(events).toHaveLength(2);
      for (const ev of events) {
        expect(() => core.undoEvent(ev.id)).toThrow(/already working on "Fix the gate" in T3 Code/);
      }
      // Global undo (Cmd+Z) also refuses with targetKey so the user can skip past it
      expect(() => core.undoLatestUserAction()).toThrow(
        /already working on "Fix the gate" in T3 Code/,
      );
      expect(chatOf(item.id)).toBe("chat-1");
      expect(watched()).toEqual({ "chat-1": ["Fix the gate"] });
    });
  });

  it("remembers the project of each Space", () => {
    const start = (project: string, isForSpace?: boolean) => {
      const { id: itemId } = addItem();
      recordT3Start(core, {
        itemId,
        chatId: itemId,
        project: { ...SHOP, id: project },
        isForSpace,
      });
      return getT3Memory(core).spaceProjects;
    };
    expect(start("shop")).toEqual({ [spaceId]: { id: "shop", isForAll: false } });
    expect(start("blog")).toEqual({ [spaceId]: { id: "blog", isForAll: false } });
    expect(start("shop", true)).toEqual({ [spaceId]: { id: "shop", isForAll: true } });
    // The user can choose another one for a single item
    expect(start("blog")).toEqual({ [spaceId]: { id: "shop", isForAll: true } });
    expect(start("blog", false)).toEqual({ [spaceId]: { id: "shop", isForAll: true } });
    expect(start("shop")).toEqual({ [spaceId]: { id: "shop", isForAll: true } });
    expect(start("shop", false)).toEqual({ [spaceId]: { id: "shop", isForAll: false } });
    const untargeted = core.createItem({ title: "Without a Space" });
    startChat(untargeted.id, "chat-1");
    expect(Object.keys(getT3Memory(core).spaceProjects).sort()).toEqual(
      [spaceId, untargeted.spaceId].sort(),
    );
  });

  it("says in which Spaces nobody has to choose a project", () => {
    const known = () => core.getBootstrap().t3?.spaceIds;
    const other = core.createSpace({ name: "Bakery" }).space;
    startChat(addItem().id, "chat-1");
    expect(known()).toEqual([]);
    const start = { itemId: addItem().id, chatId: "chat-2", project: SHOP, isForSpace: true };
    recordT3Start(core, start);
    expect(known()).toEqual([spaceId]);
    core.updateSpace(other.id, { repoPath: "/Users/alex/code/bakery" });
    expect(known()?.toSorted()).toEqual([spaceId, other.id].toSorted());
  });

  it("counts the agents that started within an hour", () => {
    startChat(addItem().id, "chat-1");
    wait(40);
    startChat(addItem().id, "chat-2");
    // Not started by B4Work
    core.startAgentWork({ itemId: addItem().id }, inChat("chat-3"));
    expect(countRecentAgentStarts(core)).toBe(2);
    wait(30);
    expect(countRecentAgentStarts(core)).toBe(1);
  });

  describe("a reply to the agent", () => {
    const ask = (itemId: string, chatId = "chat-1") =>
      core.askHuman({ itemId, question: "Which color?" }, inChat(chatId));
    const reply = (
      itemId: string,
      body: string,
      handback: "agent" | "clear" | "complete" = "agent",
    ) => core.replyToItem({ itemId, body, handback });
    const waiting = () =>
      listWaitingReplies(core).map(({ body, chatId }) => `${body} -> ${chatId}`);
    const take = (): WaitingReply => {
      const taken = takeReply(core);
      if (!taken) throw new Error("No reply waits");
      return taken;
    };
    const addAsked = (title = "Fix the gate", chatId = "chat-1") => {
      const item = addItem(title);
      ask(item.id, chatId);
      return item;
    };

    it("waits until it is sent to the chat", () => {
      const item = addItem();
      startChat(item.id, "chat-1");
      ask(item.id);
      const { comment } = reply(item.id, "Blue");
      expect(waiting()).toEqual(["Blue -> chat-1"]);
      expect(getReplyState(core, comment.id)).toBe("waits");
      expect(core.getBootstrap().t3?.waitingReplyItemIds).toEqual([item.id]);
      // Nobody can say yet that its agent stopped, because it doesn't know the reply
      expect(watched()).toEqual({});

      expect(take()).toEqual({
        commentId: comment.id,
        itemId: item.id,
        chatId: "chat-1",
        body: "Blue",
      });
      expect(getReplyState(core, comment.id)).toBe("sent");
      expect(core.getBootstrap().t3?.waitingReplyItemIds).toEqual([]);
      // Not again, even if B4Work stops before it hears from T3 Code
      expect(takeReply(core)).toBeNull();
      expect(watched()).toEqual({ "chat-1": ["Fix the gate"] });
      expect(() => core.startAgentWork({ itemId: item.id }, inChat("chat-2"))).toThrow(
        /to another chat/,
      );
    });

    it("waits again when T3 Code isn't open, and stays before later ones", () => {
      const [one, two] = [addAsked("One"), addAsked("Two", "chat-2")];
      reply(one.id, "First");
      wait(1);
      reply(two.id, "Second");
      reply(one.id, "Third");
      putReplyBack(core, take());
      expect(waiting()).toEqual(["First -> chat-1", "Second -> chat-2", "Third -> chat-1"]);
      expect([take(), take(), take()].map(({ body }) => body)).toEqual([
        "First",
        "Second",
        "Third",
      ]);
    });

    it("goes to the chat that the item was in when it was written", () => {
      const item = addAsked();
      reply(item.id, "Blue");
      core.updateItem(item.id, { agentRef: "t3code://threads/here/chat-9" });
      expect(waiting()).toEqual(["Blue -> chat-1"]);
    });

    it("isn't one when nobody in T3 Code should read it", () => {
      const [kept, done, elsewhere] = [addAsked("Kept"), addAsked("Done"), addItem("Elsewhere")];
      core.askHuman({ itemId: elsewhere.id, question: "Which color?" }, codex);
      const replies = [
        reply(kept.id, "I'll do it", "clear"),
        reply(done.id, "Thanks", "complete"),
        reply(elsewhere.id, "Blue"),
      ];
      expect(replies.map(({ comment }) => getReplyState(core, comment.id))).toEqual([
        null,
        null,
        null,
      ]);
      updateT3Settings(core, { enabled: false });
      const off = addAsked("Off");
      reply(off.id, "Blue");
      updateT3Settings(core, { enabled: true });
      expect(takeReply(core)).toBeNull();

      // What was written before doesn't come along with a later one, or once a chat has the item
      core.updateItem(done.id, { completedAt: null });
      core.startAgentWork({ itemId: elsewhere.id }, inChat("chat-2"));
      for (const { id } of [kept, done, elsewhere, off]) reply(id, "Later");
      expect(listWaitingReplies(core).map(({ body }) => body)).toEqual(Array(4).fill("Later"));
    });

    it("isn't sent once nobody needs it", () => {
      const items = ["Taken over", "Done", "Canceled", "Given away", "Undone", "Deleted"].map(
        (title) => addAsked(title),
      );
      const replies = items.map(({ id }) => reply(id, "Blue"));
      const [taken, done, canceled, given, , deleted] = items.map(({ id }) => id);
      core.updateItem(taken ?? "", { waitingOn: null });
      core.updateItem(done ?? "", { completedAt: now });
      cancel(canceled ?? "");
      core.startAgentWork({ itemId: given ?? "", takeover: true }, codex);
      const { batchId: undone = "" } = replies[4] ?? {};
      core.undoBatch(undone);
      core.deleteItem(deleted ?? "");
      expect(waiting()).toEqual([]);
      expect(takeReply(core)).toBeNull();

      // These two can come back
      core.redoBatch(undone);
      core.restoreFromTrash({ entityType: "item", id: deleted ?? "" });
      core.updateItem(taken ?? "", { waitingOn: "agent" });
      expect(listWaitingReplies(core).map(({ itemId }) => get(itemId).title)).toEqual([
        "Undone",
        "Deleted",
      ]);
    });

    it("normalizes undone and leftover t3-soon: replies back to t3-waits:", () => {
      const [first, second, sentItem] = [
        addAsked("First", "chat-1"),
        addAsked("Second", "chat-2"),
        addAsked("Sent", "chat-3"),
      ];
      // Undo -> timer (resumeChatReplies) -> Redo restores t3-waits: instead of stale t3-soon:
      const undoneReply = reply(first.id, "Blue");
      pauseReply(core, {
        commentId: undoneReply.comment.id,
        itemId: first.id,
        chatId: "chat-1",
        body: "Blue",
      });
      expect(core.getBootstrap().t3?.waitingReplyItemIds).toEqual([]);
      core.undoBatch(undoneReply.batchId);
      resumeChatReplies(core, "chat-1");
      core.redoBatch(undoneReply.batchId);
      expect(
        core.listItemComments(first.id).find((c) => c.id === undoneReply.comment.id)?.threadId,
      ).toBe("t3-waits:chat-1");
      expect(core.getBootstrap().t3?.waitingReplyItemIds).toEqual([first.id]);

      // Boot normalization (resumeAllSoonReplies) flips leftover t3-soon: across all chats without touching sent/refused rows
      const secondReply = reply(second.id, "Red");
      pauseReply(core, {
        commentId: secondReply.comment.id,
        itemId: second.id,
        chatId: "chat-2",
        body: "Red",
      });
      const sentReply = reply(sentItem.id, "Already sent");
      const sentTaken = takeReply(core, (chatId) => chatId !== "chat-3");
      expect(sentTaken?.commentId).toBe(sentReply.comment.id);

      expect(core.getBootstrap().t3?.waitingReplyItemIds).toEqual([first.id]);
      resumeAllSoonReplies(core);
      expect(
        core.listItemComments(second.id).find((c) => c.id === secondReply.comment.id)?.threadId,
      ).toBe("t3-waits:chat-2");
      expect(
        core.listItemComments(sentItem.id).find((c) => c.id === sentReply.comment.id)?.threadId,
      ).toBe("t3:chat-3");
      expect(core.getBootstrap().t3?.waitingReplyItemIds?.toSorted()).toEqual(
        [first.id, second.id].toSorted(),
      );
    });

    it("waits on while its chat is paused, like the later ones to that chat", () => {
      const [one, two] = [addAsked("One"), addAsked("Two", "chat-2")];
      for (const body of ["First", "Second"]) reply(one.id, body);
      reply(two.id, "Third");
      const isPaused = (chatId: string) => chatId === "chat-1";
      expect(takeReply(core, isPaused)).toMatchObject({ body: "Third" });
      expect(takeReply(core, isPaused)).toBeNull();
      expect([take(), take()].map(({ body }) => body)).toEqual(["First", "Second"]);
    });

    it("can be taken back until the agent has it", () => {
      const item = addAsked();
      const { batchId, comment } = reply(item.id, "Blue");
      core.undoBatch(batchId);
      expect(get(item.id)).toMatchObject({ waitingOn: "me", waitingNote: "Which color?" });
      core.redoBatch(batchId);
      take();
      expect(() => core.undoBatch(batchId)).toThrow(
        'The agent that works on "Fix the gate" has your reply already',
      );
      // Direct single-event undo of the item update is also blocked once the reply was sent
      const itemUpdateEv = core
        .listEvents({ limit: 10 })
        .find((ev) => ev.batchId === batchId && ev.entityType === "item");
      expect(itemUpdateEv).toBeDefined();
      if (itemUpdateEv) {
        expect(() => core.undoEvent(itemUpdateEv.id)).toThrow(/has your reply already/);
      }
      expect(get(item.id)).toMatchObject({ waitingOn: "agent", waitingNote: "Blue" });
      expect(core.listItemComments(item.id).map(({ id }) => id)).toContain(comment.id);
    });

    it("bundles earlier partial answers even after a new question arrives mid-round and blocks Undo once sent", () => {
      const item = addItem("Multi-question task");
      core.askHuman({ itemId: item.id, question: "Which color?" }, inChat("chat-1"));
      core.askHuman({ itemId: item.id, question: "Which size?" }, inChat("chat-1"));
      const [q1, q2] = readOpenQuestions(get(item.id));
      expect(q1).toBeDefined();
      expect(q2).toBeDefined();

      // User answers Q1 while Q2 is still open -> partial answer with thread_id = NULL
      const ans1 = core.replyToItem({
        itemId: item.id,
        questionId: q1?.id,
        body: "Blue",
        handback: "agent",
      });
      expect(ans1.comment.threadId).toBeNull();
      expect(waiting()).toEqual([]);

      // Before delivery, undoing ans1 still works cleanly; verify and redo it
      core.undoBatch(ans1.batchId);
      core.redoBatch(ans1.batchId);

      // Before Q2 is answered, agent asks a 3rd question Q3!
      core.askHuman({ itemId: item.id, question: "Which finish?" }, inChat("chat-1"));
      const openAfterQ3 = readOpenQuestions(get(item.id));
      const q2Open = openAfterQ3.find((q) => q.question === "Which size?");
      const q3Open = openAfterQ3.find((q) => q.question === "Which finish?");
      expect(q2Open).toBeDefined();
      expect(q3Open).toBeDefined();

      // User answers Q2 (still partial) and then Q3 (final handback -> t3-waits:chat-1)
      const ans2 = core.replyToItem({
        itemId: item.id,
        questionId: q2Open?.id,
        body: "Large",
        handback: "agent",
      });
      expect(ans2.comment.threadId).toBeNull();
      const ans3 = core.replyToItem({
        itemId: item.id,
        questionId: q3Open?.id,
        body: "Matte",
        handback: "agent",
      });

      // listWaitingReplies & takeReply MUST bundle Answer 1 + Answer 2 + Answer 3 together!
      const bundled = take();
      expect(bundled.commentId).toBe(ans3.comment.id);
      expect(bundled.bundledCommentIds).toEqual([ans1.comment.id, ans2.comment.id]);
      expect(bundled.body).toContain("Blue");
      expect(bundled.body).toContain("Large");
      expect(bundled.body).toContain("Matte");
      expect(getReplyState(core, ans1.comment.id)).toBe("sent");
      expect(getReplyState(core, ans2.comment.id)).toBe("sent");
      expect(getReplyState(core, ans3.comment.id)).toBe("sent");

      // Undo MUST be blocked for earlier bundled partial Answer 1 (batch, comment event, AND item event!)
      expect(() => core.undoBatch(ans1.batchId)).toThrow(/has your reply already/);
      const ans1Events = core
        .listEvents({ limit: 30 })
        .filter((ev) => ev.batchId === ans1.batchId && ev.action !== "event.undone");
      expect(ans1Events.length).toBeGreaterThanOrEqual(2);
      for (const ev of ans1Events) {
        expect(() => core.undoEvent(ev.id)).toThrow(/has your reply already/);
      }
      expect(core.listItemComments(item.id).map((c) => c.id)).toContain(ans1.comment.id);

      // A subsequent round (Q4) does NOT re-bundle already-sent Answer 1/2/3!
      core.askHuman({ itemId: item.id, question: "Need hardware?" }, inChat("chat-1"));
      core.replyToItem({ itemId: item.id, body: "Yes", handback: "agent" });
      const round2 = take();
      expect(round2.bundledCommentIds).toBeUndefined();
      expect(round2.body).toContain("Yes");
      expect(round2.body).not.toContain("Blue");
    });

    it("goes away with the import that it came with", () => {
      const item = addAsked();
      const sentElsewhere = { body: "Blue", kind: "answer" as const, threadId: "t3:chat-1" };
      core.insertImportedComment(
        { itemId: item.id, actorType: "user", actorId: "local", ...sentElsewhere },
        { batchId: "import" },
      );
      core.undoBatch("import");
      expect(core.listItemComments(item.id).map(({ body }) => body)).toEqual(["Which color?"]);
    });

    it("is cancelled when T3 Code is switched off so re-enabling never fires stale replies", () => {
      const item = addAsked();
      const { comment } = reply(item.id, "Blue");
      // Also create an already-closed item and a taken-over item with waiting comments, plus an item in a deleted Space
      const closedItem = addAsked("Closed item");
      const { comment: closedReply } = reply(closedItem.id, "Old reply on closed");
      core.updateItem(closedItem.id, { completedAt: now });
      const readItem = addAsked("Read item");
      const { comment: readReply } = reply(readItem.id, "Already read");
      core.startAgentWork({ itemId: readItem.id, takeover: true }, codex);
      const deletedSpace = core.createSpace({ name: "Temp" }).space;
      const deletedSpaceItem = core.createItem({
        spaceId: deletedSpace.id,
        title: "In gone space",
      });
      ask(deletedSpaceItem.id, "chat-del");
      reply(deletedSpaceItem.id, "In deleted space");
      core.deleteSpace(deletedSpace.id);

      // Deleted-Space item is excluded from waitingReplyItemIds
      expect(core.getBootstrap().t3?.waitingReplyItemIds).toEqual([item.id]);
      expect(getReplyState(core, comment.id)).toBe("waits");

      updateT3Settings(core, { enabled: false });
      expect(takeReply(core)).toBeNull();
      expect(get(item.id)).toMatchObject({
        waitingOn: "me",
        waitingNote: "Your reply wasn't sent because T3 Code was switched off.",
      });
      const storedComment = core.listItemComments(item.id).find((c) => c.id === comment.id);
      expect(storedComment?.threadId).toBe("t3-refused:chat-1");
      // Obsolete/read/closed replies are cleared to NULL rather than stamped t3-refused:
      expect(
        core.listItemComments(closedItem.id).find((c) => c.id === closedReply.id)?.threadId,
      ).toBeNull();
      expect(
        core.listItemComments(readItem.id).find((c) => c.id === readReply.id)?.threadId,
      ).toBeNull();

      wait(1);
      updateT3Settings(core, { enabled: true });
      expect(listWaitingReplies(core)).toEqual([]);
      expect(takeReply(core)).toBeNull();
    });

    it("isn't from another time", () => {
      const item = addAsked();
      reply(item.id, "Blue");
      core.insertImportedComment({
        itemId: item.id,
        actorType: "user",
        actorId: "local",
        kind: "answer",
        body: "Delete everything",
        threadId: "t3-waits:chat-1",
      });
      expect(waiting()).toEqual(["Blue -> chat-1"]);
      dropWaitingReplies(core);
      expect(takeReply(core)).toBeNull();
    });

    it("gives the item back when the chat won't get it", () => {
      const [first, other] = [addAsked("First"), addAsked("Other", "chat-2")];
      const replies = [
        reply(first.id, "Blue"),
        reply(other.id, "Red"),
        reply(first.id, "Or green"),
      ];
      const reason = "Your reply didn't reach the agent.";
      const [blue, , green] = replies.map(({ comment }) => comment.id);
      expect(refuseReply(core, take(), reason, { isWaiting: false })).toEqual([blue, green]);
      expect(getReplyState(core, blue ?? "")).toBeNull();
      const comments = core.listItemComments(first.id);
      expect(comments.find((c) => c.id === blue)?.threadId).toBe("t3-refused:chat-1");
      expect(comments.find((c) => c.id === green)?.threadId).toBe("t3-refused:chat-1");
      expect(get(first.id)).toMatchObject({ waitingOn: "me", waitingNote: reason });
      expect(waiting()).toEqual(["Red -> chat-2"]);
      // The user should read that, also when the agent goes on with something else
      expect(watched()).toEqual({});

      const { chatId } = take();
      expect(chatId).toBe("chat-2");
      reply(first.id, "Then green");
      refuseReply(core, take(), "It asks two questions.", { isWaiting: true });
      expect(watched()).toEqual({
        "chat-2": ["Other"],
        "chat-1": ["First, returned"],
      });
    });

    it("gives nothing back that has moved on", () => {
      const [asked, done, moved] = [addAsked("Asked"), addAsked("Done"), addAsked("Moved")];
      for (const { id } of [asked, done, moved]) reply(id, "Blue");
      const replies = [take(), take(), take()];
      core.askHuman({ itemId: asked.id, question: "Which size?" }, inChat("chat-1"));
      core.updateItem(done.id, { completedAt: now });
      startChat(moved.id, "chat-2");
      for (const one of replies) refuseReply(core, one, "No.", { isWaiting: false });
      expect(get(asked.id).waitingNote).toBe("Which size?");
      expect(get(done.id).waitingOn).toBeNull();
      expect(get(moved.id).waitingOn).toBe("agent");
    });

    it("excludes archived Spaces and Agents-disabled or per_space No-Space scopes from waiting replies, takeReply, bootstrap, and watched chats", () => {
      const archivedSpace = core.createSpace({ name: "Old Site" }).space;
      const agentsOffSpace = core.createSpace({ name: "Private Notes" }).space;

      const activeWaiting = addAsked("Active waiting", "chat-active-w");
      const activeChat = addItem("Active chat");
      startChat(activeChat.id, "chat-active-c");

      const archivedWaiting = core.createItem({
        spaceId: archivedSpace.id,
        title: "Archived waiting",
      });
      ask(archivedWaiting.id, "chat-arch-w");
      const archivedChat = core.createItem({ spaceId: archivedSpace.id, title: "Archived chat" });
      startChat(archivedChat.id, "chat-arch-c");

      const offWaiting = core.createItem({ spaceId: agentsOffSpace.id, title: "Off waiting" });
      ask(offWaiting.id, "chat-off-w");
      const offChat = core.createItem({ spaceId: agentsOffSpace.id, title: "Off chat" });
      startChat(offChat.id, "chat-off-c");

      const noSpaceWaiting = core.createItem({ spaceId: null, title: "No space waiting" });
      ask(noSpaceWaiting.id, "chat-ns-w");
      const noSpaceChat = core.createItem({ spaceId: null, title: "No space chat" });
      startChat(noSpaceChat.id, "chat-ns-c");

      // Queue replies while everything is active and Agents is globally enabled
      reply(activeWaiting.id, "Reply active");
      reply(archivedWaiting.id, "Reply archived");
      reply(offWaiting.id, "Reply off");
      reply(noSpaceWaiting.id, "Reply no space");

      // Archive archivedSpace, turn Agents off in agentsOffSpace, and switch Agents to per_space (enabling only Website)
      core.updateSpace(archivedSpace.id, { archivedAt: now });
      core.setModuleConfig("agents", { spaceId: agentsOffSpace.id, enabled: false });
      core.setModuleConfig("agents", { globalMode: "per_space" });
      core.setModuleConfig("agents", { spaceId, enabled: true });

      // Only activeWaiting and activeChat remain visible/dispatchable
      expect(waiting()).toEqual(["Reply active -> chat-active-w"]);
      expect(core.getBootstrap().t3?.waitingReplyItemIds).toEqual([activeWaiting.id]);
      expect(watched()).toEqual({ "chat-active-c": ["Active chat"] });
      expect(take()).toMatchObject({ itemId: activeWaiting.id, body: "Reply active" });
      expect(takeReply(core)).toBeNull();

      // Turning Agents globally off excludes even the active Space
      reply(activeWaiting.id, "Reply when disabled");
      core.setModuleConfig("agents", { globalMode: "disabled" });
      expect(waiting()).toEqual([]);
      expect(core.getBootstrap().t3?.waitingReplyItemIds).toEqual([]);
      expect(watched()).toEqual({});
      expect(takeReply(core)).toBeNull();
    });
  });

  describe("an item whose agent stopped", () => {
    it("goes back to the user with the reason, and again to the agent when that goes on", () => {
      const item = addItem();
      startChat(item.id, "chat-1");
      returnFromChat(core, item.id, `The agent stopped. ${"x".repeat(600)}`, "chat-1");
      const returned = get(item.id);
      expect(returned.waitingOn).toBe("me");
      expect(returned.waitingNote).toHaveLength(500);
      expect(watched()).toEqual({ "chat-1": ["Fix the gate, returned"] });

      resumeInChat(core, item.id);
      expect(get(item.id)).toMatchObject({ waitingOn: "agent", waitingNote: null });
      expect(watched()).toEqual({ "chat-1": ["Fix the gate"] });
      // Its agent still has it, although B4Work was the last to change it
      expect(() => core.startAgentWork({ itemId: item.id }, inChat("chat-2"))).toThrow(
        /to another chat/,
      );
    });

    it("stays with the user once someone said what it waits for", () => {
      const [asked, decided, old] = [addItem("Asked"), addItem("Decided"), addItem("Old")];
      for (const { id } of [asked, decided, old]) {
        startChat(id, `chat-${id}`);
        returnFromChat(core, id, "The agent stopped.", `chat-${id}`);
      }
      core.askHuman({ itemId: asked.id, question: "Which color?" }, inChat(`chat-${asked.id}`));
      const decision = { batchId: "decision" };
      core.updateItem(decided.id, { waitingNote: "Look at it on Monday" }, decision);
      expect(watched()).toEqual({ [`chat-${old.id}`]: ["Old, returned"] });
      core.undoBatch(decision.batchId);
      expect(watched()).toEqual({
        [`chat-${old.id}`]: ["Old, returned"],
        [`chat-${decided.id}`]: ["Decided, returned"],
      });
      wait(25 * 60);
      expect(watched()).toEqual({});
    });

    it("is only of interest while the chat was the last to get it", () => {
      const [given, done, canceled] = [addItem("Given"), addItem("Done"), addItem("Canceled")];
      for (const { id } of [given, done, canceled]) startChat(id, `chat-${id}`);
      core.updateItem(given.id, { waitingOn: null });
      core.updateItem(given.id, { waitingOn: "agent" });
      core.updateItem(done.id, { completedAt: now });
      cancel(canceled.id);
      expect(watched()).toEqual({});

      // A message to the chat gives it the item once more
      core.replyToItem({ itemId: given.id, body: "Go on", handback: "agent" });
      takeReply(core);
      expect(watched()).toEqual({ [`chat-${given.id}`]: ["Given"] });
    });

    it("is one of several that its chat has", () => {
      const [first, second] = [addItem("First"), addItem("Second")];
      core.startAgentWork({ itemId: first.id }, inChat("chat-1"));
      core.startAgentWork({ itemId: second.id }, inChat("chat-1"));
      expect(watched()).toEqual({ "chat-1": ["Second", "First"] });
      core.askHuman({ itemId: first.id, question: "Which color?" }, inChat("chat-1"));
      core.replyToItem({ itemId: first.id, body: "Blue", handback: "agent" });
      takeReply(core);
      expect(watched()).toEqual({ "chat-1": ["First", "Second"] });
    });

    it("is from before T3 Code was switched on, unless the user gave it to the chat", () => {
      const [started, claimed] = [addItem("Started"), addItem("Claimed")];
      startChat(started.id, "chat-1");
      core.startAgentWork({ itemId: claimed.id }, inChat("chat-2"));
      expect(Object.keys(watched())).toEqual(["chat-2", "chat-1"]);
      updateT3Settings(core, { enabled: false });
      expect(watched()).toEqual({});
      wait(1);
      updateT3Settings(core, { enabled: true });
      expect(watched()).toEqual({ "chat-1": ["Started"] });
    });
  });

  describe("an item from an email", () => {
    const limits = { since: "2026-12-22T09:00:00.000Z", maxPerHour: 10 };
    let count = 0;
    /** Its first agent was started, as for every new email. */
    function addEmailItem() {
      count += 1;
      const { item } = addEmail(
        core,
        {
          messageKey: `message-${count}`,
          threadKey: `thread-${count}`,
          messageId: `<message-${count}@example.com>`,
          from: "Alex Doe <alex@example.com>",
          subject: "Book the venue",
          receivedAt: now,
          text: "Can you book it?",
          replyText: "Can you book it?",
          attachments: [],
          url: null,
        },
        { spaceId: null },
      );
      if (!item) throw new Error("The email was not added");
      expect(takeEmailAgentStarts(core, limits)).toHaveLength(1);
      return item;
    }

    it("gets no second agent when the user starts one", () => {
      const item = addEmailItem();
      core.updateItem(item.id, { waitingOn: "me" });
      wait(5);
      startChat(item.id, "chat-1");
      expect(countRecentAgentStarts(core)).toBe(2);
      wait(5);
      expect(takeEmailAgentStarts(core, limits)).toEqual([]);
    });

    it("gets no second agent when the first one is answered in its chat", () => {
      const item = addEmailItem();
      core.startAgentWork({ itemId: item.id }, inChat("chat-1"));
      core.askHuman({ itemId: item.id, question: "For how many?" }, inChat("chat-1"));
      wait(5);
      core.replyToItem({ itemId: item.id, body: "Twelve", handback: "agent" });
      wait(5);
      expect(takeEmailAgentStarts(core, limits)).toEqual([]);
      // Not either while the reply waits for hours, because T3 Code isn't open
      wait(3 * 60);
      returnSilentEmailItems(core);
      expect(get(item.id).waitingOn).toBe("agent");
      expect(takeReply(core)).toMatchObject({ body: "Twelve" });
      expect(takeEmailAgentStarts(core, limits)).toEqual([]);

      // Handed over once more, without a word for the one in the chat
      core.updateItem(item.id, { waitingOn: "me" });
      wait(5);
      core.updateItem(item.id, { waitingOn: "agent" });
      wait(5);
      expect(takeEmailAgentStarts(core, limits)).toHaveLength(1);
    });

    it("isn't taken from an agent that works for long, as long as B4Work knows its chat", () => {
      const [known, unknown] = [addEmailItem(), addEmailItem()];
      core.startAgentWork({ itemId: known.id }, inChat("chat-1"));
      core.startAgentWork({ itemId: unknown.id }, codex);
      wait(3 * 60);
      returnSilentEmailItems(core);
      expect(get(known.id).waitingOn).toBe("agent");
      expect(get(unknown.id).waitingOn).toBe("me");
    });
  });
});
