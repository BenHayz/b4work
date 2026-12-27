import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

describe("waiting on someone else (#118)", () => {
  it("keeps meta.waitingSince intact when fixing a typo in waitingNote, and updates it when waitingOn changes", () => {
    let now = "2026-12-10T09:00:00.000Z";
    const core = new B4WorkCore(":memory:", { clock: () => new Date(now) });
    try {
      const item = core.createItem({
        title: "Quote for the roof",
        waitingOn: "other",
        waitingNote: "Mr. Kim: sends the numbres",
      });
      expect(item.meta.waitingSince).toBe("2026-12-10T09:00:00.000Z");

      // Editing only waitingNote while waitingOn stays "other" preserves waitingSince
      now = "2026-12-18T11:30:00.000Z";
      const fixed = core.updateItem(item.id, { waitingNote: "Mr. Kim: sends the numbers" });
      expect(fixed.waitingOn).toBe("other");
      expect(fixed.waitingNote).toBe("Mr. Kim: sends the numbers");
      expect(fixed.meta.waitingSince).toBe("2026-12-10T09:00:00.000Z");

      // Also preserves waitingSince for waitingOn: "me" and "agent" when only the note changes
      now = "2026-12-19T10:00:00.000Z";
      const toMe = core.updateItem(item.id, { waitingOn: "me", waitingNote: "Check the numbres" });
      expect(toMe.meta.waitingSince).toBe("2026-12-19T10:00:00.000Z");

      now = "2026-12-20T14:00:00.000Z";
      const fixedMe = core.updateItem(item.id, { waitingNote: "Check the numbers" });
      expect(fixedMe.meta.waitingSince).toBe("2026-12-19T10:00:00.000Z");

      // Transitioning waitingOn kind (me -> agent -> other) refreshes waitingSince
      now = "2026-12-21T08:00:00.000Z";
      const toAgent = core.updateItem(item.id, {
        waitingOn: "agent",
        waitingNote: "Compare quotes",
      });
      expect(toAgent.meta.waitingSince).toBe("2026-12-21T08:00:00.000Z");

      now = "2026-12-22T09:15:00.000Z";
      const backToOther = core.updateItem(item.id, {
        waitingOn: "other",
        waitingNote: "Alex: confirms price",
      });
      expect(backToOther.meta.waitingSince).toBe("2026-12-22T09:15:00.000Z");
    } finally {
      core.close();
    }
  });

  it("clears waitingNote and waitingSince whenever waitingOn is cleared, and restores both on Undo", () => {
    let now = "2026-12-10T09:00:00.000Z";
    const core = new B4WorkCore(":memory:", { clock: () => new Date(now) });
    try {
      const item = core.createItem({
        title: "Paint color for the door",
        waitingOn: "other",
        waitingNote: "Alex: picks one",
      });
      expect(item.waitingNote).toBe("Alex: picks one");
      expect(item.meta.waitingSince).toBe("2026-12-10T09:00:00.000Z");

      // Clearing waitingOn alone clears waitingNote and waitingSince too
      now = "2026-12-18T10:00:00.000Z";
      const cleared = core.updateItem(
        item.id,
        { scheduledFor: "2026-12-18", waitingOn: null },
        { batchId: "clear-waiting" },
      );
      expect(cleared.waitingOn).toBeNull();
      expect(cleared.waitingNote).toBeNull();
      expect(cleared.meta.waitingSince).toBeUndefined();

      // Undo restores waitingOn, waitingNote, and meta.waitingSince together
      core.undoBatch("clear-waiting");
      const restored = core.getItem(item.id);
      expect(restored?.waitingOn).toBe("other");
      expect(restored?.waitingNote).toBe("Alex: picks one");
      expect(restored?.meta.waitingSince).toBe("2026-12-10T09:00:00.000Z");

      // Re-clearing and later moving to Needs me never resurrects the old note
      core.updateItem(item.id, { waitingOn: null });
      const needsMe = core.updateItem(item.id, { waitingOn: "me" });
      expect(needsMe.waitingOn).toBe("me");
      expect(needsMe.waitingNote).toBeNull();

      // Creating an item without waitingOn never stores an orphan waitingNote
      const orphan = core.createItem({
        title: "No waiter",
        waitingNote: "Should not linger",
      });
      expect(orphan.waitingOn).toBeNull();
      expect(orphan.waitingNote).toBeNull();
    } finally {
      core.close();
    }
  });
});
