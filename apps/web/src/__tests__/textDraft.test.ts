import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../lib/api.ts";
import { type SaveOptions, TextDraft, type TextStore } from "../lib/textDraft.ts";
import { pageStore } from "../modules/pages/pageStore.ts";

const PLAN = "Pack the kitchen last.\n\n- [ ] Find boxes\n- [ ] Call the movers";

describe("TextDraft", () => {
  let server: { title: string; contentMd: string; version: number };
  /** What was sent, with the options of the save */
  let sent: [string, SaveOptions][];
  let isReachable: boolean;
  /** Saves the page, but the answer gets lost. */
  let losesAnswer: boolean;
  let draft: TextDraft;

  /** Someone else saves the page. */
  const byOthers = (change: Partial<typeof server>) => {
    server = { ...server, ...change, version: server.version + 1 };
  };
  const answer = async (change: Partial<typeof server>) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (!isReachable) throw new TypeError("Failed to fetch");
    byOthers(change);
    if (!losesAnswer) return server;
    losesAnswer = false;
    throw new TypeError("Failed to fetch");
  };
  const store: TextStore = {
    load: async () => server,
    saveText: async (contentMd, { expectedVersion, ...options }) => {
      sent.push([contentMd, options]);
      if (expectedVersion !== server.version) throw new ApiError("Changed", 409, "CONFLICT");
      return answer({ contentMd });
    },
    saveTitle: async (title, options) => {
      sent.push([title, options]);
      return answer({ title });
    },
  };
  const state = () => draft.getState();
  const pause = () => vi.advanceTimersByTimeAsync(1_000);

  beforeEach(() => {
    vi.useFakeTimers();
    server = { title: "Moving", contentMd: PLAN, version: 3 };
    sent = [];
    isReachable = true;
    losesAnswer = false;
    draft = new TextDraft(server, store);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("saves once someone stops typing", async () => {
    draft.writeText(`${PLAN}.`);
    await vi.advanceTimersByTimeAsync(600);
    draft.writeText(`${PLAN}..`);
    await vi.advanceTimersByTimeAsync(600);
    expect(sent).toEqual([]);
    expect(state().status).toBe("waiting");
    await vi.advanceTimersByTimeAsync(120);
    expect(state().status).toBe("saving");
    await pause();
    expect(state().status).toBe("saved");
    expect(sent).toEqual([[`${PLAN}..`, { autosave: true }]]);
    draft.writeText(`${PLAN}..`);
    await pause();
    expect(sent).toHaveLength(1);
  });

  it("saves one thing after the other, with what was typed meanwhile", async () => {
    draft.writeText("One");
    const first = draft.save();
    draft.writeText("One, two");
    const second = draft.save({ batchId: "batch" });
    await vi.advanceTimersByTimeAsync(60);
    draft.writeText("One, two, three");
    await pause();
    await Promise.all([first, second]);
    expect(sent).toEqual([
      ["One, two", {}],
      ["One, two, three", { autosave: true }],
    ]);
    expect(server.contentMd).toBe("One, two, three");
    expect(draft.isSaved).toBe(true);
  });

  it("saves a title when someone is done with it, and never an empty one", async () => {
    draft.writeTitle("Moving ho");
    draft.writeText("New text");
    await pause();
    expect(sent).toEqual([["New text", { autosave: true }]]);
    expect(draft.isSaved).toBe(false);
    draft.writeTitle("Moving house ");
    const saved = draft.save();
    await pause();
    await saved;
    expect(server.title).toBe("Moving house");
    expect(state().title).toBe("Moving house");
    expect(draft.isSaved).toBe(true);

    draft.writeTitle(" ");
    await draft.save();
    expect(state().title).toBe(" "); // Someone is still typing
    await draft.finishTitle();
    expect(state().title).toBe("Moving house");
    expect(sent).toHaveLength(2);
  });

  it("shows what others change, but keeps a title that someone is typing", async () => {
    byOthers({ contentMd: "By Codex", title: "Plan" });
    draft.receive(server);
    await pause();
    expect(state()).toMatchObject({ title: "Plan", contentMd: "By Codex", status: "saved" });

    draft.writeTitle("Pla");
    byOthers({ contentMd: "By Codex again", title: "Plans" });
    draft.receive(server);
    await pause();
    expect(state()).toMatchObject({ title: "Pla", contentMd: "By Codex again" });
    // An older answer can arrive late
    draft.receive({ title: "Moving", contentMd: PLAN, version: 3 });
    await pause();
    expect(state().contentMd).toBe("By Codex again");
    expect(sent).toEqual([]);
  });

  it("keeps both texts when someone else saves first", async () => {
    draft.writeText(PLAN.replace("last", "first"));
    byOthers({ contentMd: PLAN.replace("[ ] Call", "[x] Call") });
    await pause();
    const both = PLAN.replace("last", "first").replace("[ ] Call", "[x] Call");
    expect(server.contentMd).toBe(both);
    expect(state()).toMatchObject({ contentMd: both, status: "saved", clashes: [] });

    // Or while someone is still typing
    draft.writeText(`${both}\n- [ ] Clean up`);
    byOthers({ contentMd: `Soon!\n\n${both}` });
    draft.receive(server);
    await vi.advanceTimersByTimeAsync(10);
    expect(state().contentMd).toBe(`Soon!\n\n${both}\n- [ ] Clean up`);
    await pause();
    expect(server.contentMd).toBe(state().contentMd);
  });

  describe("when both change the same line", () => {
    const mine = PLAN.replace("last.", "first.").replace("Find", "Buy");
    const theirs = PLAN.replace("last.", "on Friday.").replace("movers", "movers again");

    beforeEach(async () => {
      draft.writeText(mine);
      byOthers({ contentMd: theirs });
      await pause();
    });

    it("saves nothing until the user has chosen", async () => {
      expect(state()).toMatchObject({
        contentMd: mine,
        status: "stuck",
        clashes: [{ mine: "Pack the kitchen first.", theirs: "Pack the kitchen on Friday." }],
      });
      draft.writeText(`${mine} again`);
      await pause();
      await expect(draft.save()).rejects.toThrow("Choose which ones to keep first");
      expect(sent).toHaveLength(1);
      expect(server.contentMd).toBe(theirs);
    });

    it("keeps my line, and what the other person did elsewhere", async () => {
      draft.askToChoose(true);
      expect(state().isChoosing).toBe(true);
      const chosen = draft.choose("mine");
      await vi.advanceTimersByTimeAsync(10);
      // Clashes and dialog state remain intact until the save succeeds
      expect(state()).toMatchObject({
        status: "saving",
        isChoosing: true,
        clashes: [{ mine: "Pack the kitchen first.", theirs: "Pack the kitchen on Friday." }],
      });
      await pause();
      await chosen;
      expect(state()).toMatchObject({ clashes: [], isChoosing: false, status: "saved" });
      expect(server.contentMd).toBe(mine.replace("movers", "movers again"));
      expect(draft.isSaved).toBe(true);
    });

    it("takes the other line, after mine is in the history", async () => {
      const chosen = draft.choose("theirs");
      await pause();
      await chosen;
      expect(sent.slice(1).map(([text]) => text)).toEqual([
        mine.replace("movers", "movers again"),
        theirs.replace("Find", "Buy"),
      ]);
      expect(server.contentMd).toBe(theirs.replace("Find", "Buy"));
    });

    it("preserves conflicting edits and clashes when choosing 'theirs' fails before history is saved", async () => {
      draft.askToChoose(true);
      const diskFull = new ApiError("The disk is full.", 507, "DISK_FULL");
      const origSaveText = store.saveText;
      let shouldFail = true;
      const saveSpy = vi.spyOn(store, "saveText").mockImplementation(async (contentMd, opts) => {
        if (shouldFail) throw diskFull;
        return origSaveText(contentMd, opts);
      });

      const failed = draft.choose("theirs").catch((err: unknown) => err);
      await pause();
      expect(await failed).toBe(diskFull);

      // User's conflicting edits, clash state, and dialog stay intact — nothing destroyed!
      expect(state()).toMatchObject({
        contentMd: mine,
        status: "stuck",
        isChoosing: true,
        clashes: [{ mine: "Pack the kitchen first.", theirs: "Pack the kitchen on Friday." }],
      });
      expect(draft.canClose).toBe(false);
      expect(server.contentMd).toBe(theirs);

      // Once saving works again, retrying "theirs" preserves mine in history then saves theirs
      shouldFail = false;
      const retried = draft.choose("theirs");
      await pause();
      await retried;
      expect(sent.slice(1).map(([text]) => text)).toEqual([
        mine.replace("movers", "movers again"),
        theirs.replace("Find", "Buy"),
      ]);
      expect(server.contentMd).toBe(theirs.replace("Find", "Buy"));
      expect(state()).toMatchObject({ clashes: [], isChoosing: false, status: "saved" });
      saveSpy.mockRestore();
    });

    it("preserves mine in server history and retries when the second save of 'theirs' fails", async () => {
      const diskFull = new ApiError("The disk is full.", 507, "DISK_FULL");
      const origSaveText = store.saveText;
      let calls = 0;
      const saveSpy = vi.spyOn(store, "saveText").mockImplementation(async (contentMd, opts) => {
        calls += 1;
        if (calls === 2) throw diskFull;
        return origSaveText(contentMd, opts);
      });

      const failed = draft.choose("theirs").catch((err: unknown) => err);
      await pause();
      expect(await failed).toBe(diskFull);

      // Step 1 already saved mine into server history, and local text holds chosen resolution
      expect(server.contentMd).toBe(mine.replace("movers", "movers again"));
      expect(state()).toMatchObject({
        contentMd: theirs.replace("Find", "Buy"),
        status: "stuck",
        error: diskFull,
        clashes: [],
        isChoosing: false,
      });

      // Automatic disk-full retry completes Step 2
      await vi.advanceTimersByTimeAsync(5_200);
      expect(server.contentMd).toBe(theirs.replace("Find", "Buy"));
      expect(state()).toMatchObject({ status: "saved", error: null });
      saveSpy.mockRestore();
    });

    it("reloads updated clashes if someone else edits again during choose()", async () => {
      draft.askToChoose(true);
      byOthers({
        contentMd: PLAN.replace("last.", "on Sunday.").replace("movers", "movers again"),
      });
      const failed = draft.choose("mine").catch((err: Error) => err.message);
      await pause();
      expect(await failed).toBe(
        "Someone else has changed the same lines. Choose which ones to keep first.",
      );
      expect(state()).toMatchObject({
        contentMd: mine,
        status: "stuck",
        isChoosing: true,
        clashes: [{ mine: "Pack the kitchen first.", theirs: "Pack the kitchen on Sunday." }],
      });
    });

    it("asks no more once the lines are the same, or the other change is gone", async () => {
      draft.writeText(mine.replace("first.", "on Friday."));
      expect(state().clashes).toEqual([]);
      await pause();
      expect(server.contentMd).toBe(theirs.replace("Find", "Buy"));

      draft.writeText("All new");
      byOthers({ contentMd: "Not at all" });
      await pause();
      expect(state().clashes).toHaveLength(1);
      byOthers({ contentMd: theirs.replace("Find", "Buy") });
      draft.receive(server);
      await pause();
      expect(state()).toMatchObject({ clashes: [], status: "saved" });
      expect(server.contentMd).toBe("All new");
    });
  });

  it("tries again by itself while the server can't be reached", async () => {
    isReachable = false;
    draft.writeText("Typed on the train");
    draft.writeTitle("Train");
    const saved = draft.save().catch((error: Error) => error.message);
    await pause();
    expect(await saved).toBe("Failed to fetch");
    expect(state()).toMatchObject({ status: "stuck", error: expect.any(TypeError) });
    isReachable = true;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(server).toMatchObject({ title: "Train", contentMd: "Typed on the train" });
    expect(state()).toMatchObject({ status: "saved", error: null });
  });

  it("knows its own text again when only the answer got lost", async () => {
    losesAnswer = true;
    draft.writeText("Typed on the train");
    await pause();
    expect(state().status).toBe("stuck");
    draft.writeText("Typed on the train home");
    draft.receive(server);
    await pause();
    expect(state()).toMatchObject({ status: "saved", clashes: [] });
    expect(server.contentMd).toBe("Typed on the train home");
  });

  it("doesn't try again when the server refuses, until something changes", async () => {
    const saveText = vi.spyOn(store, "saveText").mockRejectedValue(new ApiError("Too long", 413));
    draft.writeText("A very long text");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(saveText).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ status: "stuck", error: expect.any(ApiError) });
    draft.writeText("Short");
    expect(state()).toMatchObject({ status: "waiting", error: null });
    await pause();
    expect(saveText).toHaveBeenCalledTimes(2);
    saveText.mockRestore();
  });

  it("tries again by itself every 5 seconds after a full disk error and saves once room returns (#77)", async () => {
    const diskFullErr = new ApiError(
      "The disk of this computer is full, so nothing can be saved. Make some room, then try again.",
      507,
      "DISK_FULL",
      { kind: "disk_full" },
    );
    let diskFull = true;
    const origSaveText = store.saveText;
    const saveText = vi.spyOn(store, "saveText").mockImplementation(async (contentMd, opts) => {
      if (diskFull) throw diskFullErr;
      return origSaveText(contentMd, opts);
    });

    draft.writeText("Important notes written when disk filled up");
    await pause();
    expect(saveText).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({
      status: "stuck",
      error: diskFullErr,
      contentMd: "Important notes written when disk filled up",
    });
    expect(draft.canClose).toBe(false);

    // Still full after 5s -> retries once and stays stuck with the same text
    await vi.advanceTimersByTimeAsync(5_000);
    expect(saveText).toHaveBeenCalledTimes(2);
    expect(state()).toMatchObject({
      status: "stuck",
      error: diskFullErr,
      contentMd: "Important notes written when disk filled up",
    });

    // Free disk space -> next 5s retry saves automatically without losing a word
    diskFull = false;
    await vi.advanceTimersByTimeAsync(5_100);
    expect(saveText).toHaveBeenCalledTimes(3);
    expect(server.contentMd).toBe("Important notes written when disk filled up");
    expect(state()).toMatchObject({ status: "saved", error: null });
    expect(draft.canClose).toBe(true);
    saveText.mockRestore();
  });

  it("clears stale #sent after a save resolves so a remote revert never resurrects deleted lines", async () => {
    draft.writeText("Line 1\nLine 2");
    await pause();
    expect(server).toMatchObject({ contentMd: "Line 1\nLine 2", version: 4 });

    // Another window adds Line 3
    byOthers({ contentMd: "Line 1\nLine 2\nLine 3" });
    draft.receive(server);
    await pause();
    expect(state()).toMatchObject({ contentMd: "Line 1\nLine 2\nLine 3", status: "saved" });

    // Another window reverts back to the exact earlier saved text ("Line 1\nLine 2")
    byOthers({ contentMd: "Line 1\nLine 2" });
    draft.receive(server);
    await pause();
    expect(state()).toMatchObject({ contentMd: "Line 1\nLine 2", status: "saved", clashes: [] });
    expect(server.contentMd).toBe("Line 1\nLine 2");
    expect(sent).toHaveLength(1);
  });

  it("knows whether the window can close without losing anything", async () => {
    expect(draft.canClose).toBe(true);
    draft.writeText("Short"); // The browser still finishes one request of this size
    expect(draft.canClose).toBe(true);
    draft.writeTitle("Moving house"); // These are two requests
    expect(draft.canClose).toBe(false);
    void draft.save();
    await vi.advanceTimersByTimeAsync(10);
    expect(draft.canClose).toBe(false);
    await pause();
    expect(draft.canClose).toBe(true);
    // An unsaved title alone (such as a 2-step page rename) must still block closing
    draft.writeTitle("Moving [2026]");
    expect(draft.canClose).toBe(false);
    const savedTitle = draft.finishTitle();
    await pause();
    await savedTitle;
    expect(draft.canClose).toBe(true);
    // Over 60,000 UTF-8 JSON bytes blocks closing (both ASCII and multibyte/escaped under 20k chars)
    draft.writeText("Long ".repeat(13_000));
    expect(draft.canClose).toBe(false);
    await pause();
    expect(draft.canClose).toBe(true);
    draft.writeText("\u0001".repeat(10_500));
    expect(draft.canClose).toBe(false);
    await pause();
    expect(draft.canClose).toBe(true);
    draft.writeText("あ".repeat(20_001));
    expect(draft.canClose).toBe(false);
    await pause();
    expect(draft.canClose).toBe(true);
    isReachable = false;
    draft.writeText("Short");
    await pause();
    expect(draft.canClose).toBe(false);
  });

  it("blocks closing during an unsaved 2-step pageStore rename with wiki-link-breaking characters", async () => {
    const queryClient = new QueryClient();
    const backlinksSpy = vi
      .spyOn(api, "getPageBacklinks")
      .mockResolvedValue({ backlinks: [], outgoing: [] });
    const updateSpy = vi.spyOn(api, "updatePage").mockResolvedValue({
      page: {
        id: "p1",
        spaceId: "space-default",
        listId: null,
        kind: "doc",
        title: "Notes [2026]",
        contentMd: "Saved body",
        dateKey: null,
        linkedItemId: null,
        version: 2,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
        deletedAt: null,
      },
    });
    const pageDraft = new TextDraft(
      { title: "Notes", contentMd: "Saved body", version: 1 },
      pageStore("p1", queryClient, vi.fn()),
    );

    expect(pageDraft.canClose).toBe(true);
    pageDraft.writeTitle("Notes [2026]");
    expect(pageDraft.canClose).toBe(false);

    const saving = pageDraft.finishTitle();
    await vi.advanceTimersByTimeAsync(10);
    await saving;
    expect(backlinksSpy).toHaveBeenCalledWith("p1");
    expect(updateSpy).toHaveBeenCalledWith(
      "p1",
      { title: "Notes [2026]", refactorWikiLinks: false },
      { batchId: expect.any(String) },
    );
    expect(pageDraft.canClose).toBe(true);

    backlinksSpy.mockRestore();
    updateSpy.mockRestore();
  });

  it("forgets what isn't saved when the page is deleted", async () => {
    draft.writeText("Typed on the train");
    draft.writeTitle("Train");
    draft.discard();
    expect(draft.isSaved).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent).toEqual([]);
  });

  it("is empty again when the log of a day is undone, unless someone is writing", async () => {
    const nothing = { title: "Moving", contentMd: "", version: 0 };
    draft.receive(nothing);
    await pause();
    expect(state()).toMatchObject({ contentMd: "", status: "saved" });

    draft = new TextDraft(server, store);
    draft.writeText(`${PLAN}.`);
    server = nothing;
    draft.receive(nothing);
    await pause();
    expect(server).toMatchObject({ contentMd: `${PLAN}.`, version: 1 });
  });

  it("writes a page again that someone has deleted, and joins one that someone has started", async () => {
    server = { title: "Daily log", contentMd: "", version: 0 };
    draft = new TextDraft(server, store);
    draft.writeText("Slept well");
    byOthers({ contentMd: "Fixed the menu" });
    await pause();
    expect(server).toMatchObject({ contentMd: "Slept well\n\nFixed the menu", version: 2 });

    server = { title: "Daily log", contentMd: "", version: 0 };
    draft.writeText("Slept well\n\nFixed the menu\n\nRan");
    await pause();
    expect(server).toMatchObject({ contentMd: "Slept well\n\nFixed the menu\n\nRan", version: 1 });
  });

  it("skips saving an over-long title while continuing to save body edits cleanly", async () => {
    draft = new TextDraft(server, { ...store, maxTitleLength: 20 });
    const tooLong = "x".repeat(35);
    draft.writeTitle(tooLong);
    draft.writeText("Updated body while title is too long");
    const saving = draft.save();
    await pause();
    await saving;

    // Body saved cleanly, over-long title was NOT sent, and draft is NOT stuck
    expect(server.contentMd).toBe("Updated body while title is too long");
    expect(server.title).toBe("Moving");
    expect(state()).toMatchObject({ title: tooLong, status: "saved", error: null });
    expect(draft.canClose).toBe(true);

    // Once trimmed within limit, the title saves normally
    draft.writeTitle("Short enough");
    const finishing = draft.finishTitle();
    await pause();
    await finishing;
    expect(server.title).toBe("Short enough");
    expect(state()).toMatchObject({ title: "Short enough", status: "saved" });
  });
});
