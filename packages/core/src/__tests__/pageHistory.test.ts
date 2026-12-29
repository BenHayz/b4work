import type { UpdatePageInput } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import type { MutationOptions } from "../context.ts";

const AGENT: MutationOptions = { actor: { type: "agent", id: "claude-code" } };

describe("page text and its history", () => {
  let core: B4WorkCore;
  let now: Date;
  let pageId: string;

  const at = (time: string) => {
    now = new Date(`2026-12-22T${time}Z`);
  };
  const text = () => core.getPage(pageId)?.contentMd ?? "";
  const save = (patch: UpdatePageInput, options?: MutationOptions) =>
    core.updatePage(pageId, patch, options);
  const autosave = (contentMd: string, options?: MutationOptions) =>
    save({ contentMd, autosave: true }, options);
  const entries = () => core.listPageRevisions(pageId).map((revision) => revision.contentMd);
  const latestEventId = () => core.listEvents({ limit: 1 })[0]?.id ?? "";
  const undoLatest = () => core.undoEvent(latestEventId());

  beforeEach(() => {
    at("09:58:00");
    core = new B4WorkCore(":memory:", { clock: () => now });
    pageId = core.createPage({ title: "Notes", contentMd: "Start" }).id;
  });

  afterEach(() => core.close());

  describe("while you type", () => {
    it("keeps one entry for every ten minutes, next to the version the page began with", () => {
      for (const time of ["09:58:30", "09:59:30", "10:00:30", "10:04:00", "10:09:59", "10:10:00"]) {
        at(time);
        autosave(`${text()} ${time}`);
      }
      expect(entries()).toEqual([
        "Start 09:58:30 09:59:30 10:00:30 10:04:00 10:09:59 10:10:00",
        "Start 09:58:30 09:59:30 10:00:30 10:04:00 10:09:59",
        "Start 09:58:30 09:59:30",
        "Start",
      ]);
      // An entry carries the version, title and time of the text it holds
      const [latest, previous] = core.listPageRevisions(pageId);
      expect(latest?.version).toBe(core.getPage(pageId)?.version);
      expect(previous?.createdAt).toBe("2026-12-22T10:09:59.000Z");
      save({ title: "Renamed", autosave: true });
      const afterRename = core.listPageRevisions(pageId);
      expect(afterRename[0]?.title).toBe("Renamed");
      expect(afterRename[1]?.title).toBe("Notes");
      expect(entries()).toHaveLength(5);
    });

    it("only saves a daily log that is still the one someone has seen", () => {
      const dateKey = "2026-12-22";
      const write = (contentMd: string, expectedVersion: number) =>
        core.upsertDailyLog({ dateKey, contentMd, expectedVersion });
      expect(() => write("Slept", 1)).toThrow('"Daily log · Tue, Dec 22" has changed');
      expect(write("Slept", 0).version).toBe(1);
      expect(() => write("Ran", 0)).toThrow("has changed since you read it");
      expect(write("Slept well", 1).version).toBe(2);
      // Opening it changes nothing, so it can't be too late for that
      expect(core.upsertDailyLog({ dateKey, expectedVersion: 0 }).contentMd).toBe("Slept well");
    });

    it("does the same for the daily log", () => {
      const log = (contentMd: string) =>
        core.upsertDailyLog({ dateKey: "2026-12-22", contentMd, autosave: true });
      pageId = log("Slept").id;
      log("Slept well");
      log("Slept well and ran");
      expect(entries()).toEqual(["Slept well and ran", "Slept"]);
    });

    it("keeps what a save removed when that is more than a line", () => {
      const paragraph =
        "A paragraph that is a good deal longer than a single line of text. ".repeat(2);
      autosave(`Start. ${paragraph}`);
      autosave(`Start. ${paragraph}Done`);
      autosave("Start. ");
      autosave("Start. Again");
      expect(entries()).toEqual(["Start. Again", `Start. ${paragraph}Done`, "Start"]);
    });

    it("never writes over an entry by someone else, or one that is not what you typed on", () => {
      autosave("Start, me");
      autosave("Start, me, agent", AGENT);
      autosave("Start, me, agent, agent again", AGENT);
      autosave("Start, me, agent, agent again, me");
      expect(entries()).toEqual([
        "Start, me, agent, agent again, me",
        "Start, me, agent, agent again",
        "Start, me, agent",
        "Start, me",
        "Start",
      ]);

      // Undo changes the page without an entry, so what it took back must stay in the list
      undoLatest();
      expect(text()).toBe("Start, me, agent, agent again");
      autosave("Start, me, agent, agent again, then something else");
      expect(entries().slice(0, 2)).toEqual([
        "Start, me, agent, agent again, then something else",
        "Start, me, agent, agent again, me",
      ]);
    });

    it("starts a new entry for any other kind of save", () => {
      autosave("Start 1");
      save({ contentMd: "Start" }); // For example: restoring the first version
      save({ contentMd: "Start 2" });
      expect(entries()).toEqual(["Start 2", "Start", "Start 1", "Start"]);
    });
  });

  describe("undo", () => {
    const sentence = "🎉 A long page with some text. ";
    const wholeText = `${sentence.repeat(40)}😀 and an end.`;

    it.each([
      ["typing at the end", `${wholeText} More`],
      ["typing at the start", `First ${wholeText}`],
      ["a word in the middle", wholeText.replace("text. 🎉 A long", "text. 🎉 A very long")],
      ["one emoji for another that is half the same", wholeText.replace("😀", "😃")],
      ["one more of the same sentence", `${sentence}${wholeText}`],
      ["many places at once", wholeText.replaceAll("some", "no")],
      ["removing everything", ""],
    ])("gives back the exact text after %s", (_name, changed) => {
      save({ contentMd: wholeText });
      save({ contentMd: changed });
      undoLatest();
      expect(text()).toBe(wholeText);
      undoLatest(); // Redo
      expect(text()).toBe(changed);
      undoLatest();
      expect(text()).toBe(wholeText);
    });

    it("steps back through every autosave, also those that share an entry", () => {
      const steps = ["Start a", "Start a b", "Start a b c"].map((contentMd) => {
        autosave(contentMd);
        return latestEventId();
      });
      for (const [index, expected] of ["Start a b", "Start a", "Start"].entries()) {
        core.undoEvent(steps.at(-1 - index) ?? "");
        expect(text()).toBe(expected);
      }
    });

    it("refuses when the text changed again since, wherever that was", () => {
      save({ contentMd: "One. Two. Three. Four. Five. Six. Seven. Eight. Nine. Ten." });
      save({ contentMd: "1. Two. Three. Four. Five. Six. Seven. Eight. Nine. Ten." });
      const first = latestEventId();
      save({ contentMd: "1. Two. Three. Four. Five. Six. Seven. Eight. Nine. 10." });
      expect(() => core.undoEvent(first)).toThrow(
        `Can't undo this: "Content" on "Notes" was changed again later. Undo that first.`,
      );
      expect(text()).toBe("1. Two. Three. Four. Five. Six. Seven. Eight. Nine. 10.");
    });

    it("still works for edits saved by earlier versions, which kept the whole text", () => {
      save({ contentMd: "Start and more", title: "New title" });
      const change = core.conn.db.prepare(
        "UPDATE event_log SET patch_before_json = ?, patch_after_json = ? WHERE id = ?",
      );
      change.run(
        JSON.stringify({ title: "Notes", contentMd: "Start" }),
        JSON.stringify({ title: "New title", contentMd: "Start and more" }),
        latestEventId(),
      );
      undoLatest();
      expect(core.getPage(pageId)).toMatchObject({ title: "Notes", contentMd: "Start" });
      undoLatest();
      expect(core.getPage(pageId)).toMatchObject({
        title: "New title",
        contentMd: "Start and more",
      });
    });
  });

  it("logs what changed with a little of the text around it, and never half an emoji", () => {
    const row = (count: number) => "😀".repeat(count);
    save({ contentMd: `${row(30)}x-x${row(30)}` });
    save({ contentMd: `${row(30)}x+x${row(30)}` });
    const [event] = core.listEvents({ limit: 1 });
    expect(event?.patchBefore).toMatchObject({ contentMd: { text: `${row(12)}x-x${row(12)}` } });
    expect(event?.patchAfter).toMatchObject({ contentMd: { text: `${row(12)}x+x${row(12)}` } });
  });

  it("leaves a long change out of what the app loads first", () => {
    save({ contentMd: "x".repeat(300) });
    expect(core.getBootstrap().recentEvents[0]?.patchAfter).toMatchObject({
      contentMd: { text: "[300 chars]" },
    });
  });

  it("does not store a long page again with every save", () => {
    let contentMd = "A normal sentence of notes about the day. ".repeat(400);
    save({ contentMd });
    const stored = () => {
      const { bytes } = core.conn.db
        .prepare(
          `SELECT (SELECT SUM(LENGTH(patch_before_json) + LENGTH(patch_after_json)) FROM event_log)
                + (SELECT SUM(LENGTH(content_md)) FROM page_revisions) AS bytes`,
        )
        .get() as { bytes: number };
      return bytes;
    };
    const before = stored();
    for (let minute = 0; minute < 60; minute += 1) {
      at(`11:${String(minute).padStart(2, "0")}:00`);
      contentMd += "More words. ";
      autosave(contentMd);
    }
    // Six entries for the hour. Every save on its own would have been 60, and twice that in the log.
    expect(stored() - before).toBeLessThan(contentMd.length * 8);
  });

  it("records revisions on Undo/Redo and trashed-page wiki-link refactors, and refuses deleting the latest revision after metadata bumps", () => {
    // 1) Undo and Redo of page edits record matching page_revisions entries
    save({ title: "Guide", contentMd: "Draft v2" });
    const editEvId = latestEventId();
    const undoEv = core.undoEvent(editEvId);
    const revsAfterUndo = core.listPageRevisions(pageId);
    expect(revsAfterUndo[0]).toMatchObject({
      title: "Notes",
      contentMd: "Start",
      version: core.getPage(pageId)?.version,
    });

    core.undoEvent(undoEv.id); // Redo
    const revsAfterRedo = core.listPageRevisions(pageId);
    expect(revsAfterRedo[0]).toMatchObject({
      title: "Guide",
      contentMd: "Draft v2",
      version: core.getPage(pageId)?.version,
    });

    // 2) updatePageWithRefactor on a trashed citing page records a page_revisions entry
    const target = core.createPage({ title: "OldRef", contentMd: "Target" });
    const trashedCiting = core.createPage({ title: "Citing", contentMd: "See [[OldRef]]" });
    core.deletePage(trashedCiting.id);
    core.updatePageWithRefactor(target.id, { title: "NewRef", refactorWikiLinks: true });
    core.restoreFromTrash({ entityType: "page", id: trashedCiting.id });
    const citingRevs = core.listPageRevisions(trashedCiting.id);
    expect(citingRevs[0]?.contentMd).toBe("See [[NewRef]]");

    // 3) deletePageRevision refuses deleting the sole/latest revision even after non-content version bumps
    const sp = core.createSpace({ name: "Docs", template: "project" }).space;
    const solo = core.createPage({ title: "Sole version", contentMd: "Only text" });
    const [soleRev] = core.listPageRevisions(solo.id);
    expect(soleRev).toBeDefined();
    // Move Space bumps page.version from 1 -> 2 without creating a new revision row
    core.updatePage(solo.id, { spaceId: sp.id });
    expect(core.getPage(solo.id)?.version).toBe(2);
    expect(core.listPageRevisions(solo.id)).toHaveLength(1);
    expect(() => core.deletePageRevision(solo.id, soleRev?.id ?? "")).toThrow(
      /current version can't be removed/,
    );
    expect(core.listPageRevisions(solo.id)).toHaveLength(1);
  });
});
