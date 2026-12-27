import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { B4WorkError } from "../errors.ts";

describe("Issue #12: Plain-language undo/redo and module-disabled errors", () => {
  let core: B4WorkCore;

  beforeEach(() => {
    core = new B4WorkCore(":memory:", {
      clock: () => new Date(2026, 11, 26, 10, 0, 0),
    });
  });

  afterEach(() => {
    core.close();
  });

  function expectPlainError(fn: () => unknown, expectedCode: B4WorkError["code"]): string {
    try {
      fn();
      throw new Error("Expected B4WorkError to be thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(B4WorkError);
      const bErr = err as B4WorkError;
      expect(bErr.code).toBe(expectedCode);
      expect(bErr.message).not.toMatch(/\bentity\b/i);
      expect(bErr.message).not.toMatch(/Cannot undo: entity was already restored/i);
      expect(bErr.message).not.toMatch(/\bpayload\b/i);
      expect(bErr.message).not.toMatch(/\bparent_id\b|\bcycle_id\b|\bstatus_id\b/);
      return bErr.message;
    }
  }

  it("explains already-restored, already-deleted, and already-undone undo errors in plain words", () => {
    const { space } = core.createSpace({ name: "Home", template: "project" });
    const item = core.createItem({ spaceId: space.id, title: "Paint the fence" });

    // Delete item, restore it via Trash, then try undoing the original delete event
    core.deleteItem(item.id);
    const deleteEv = core
      .listEvents({ limit: 5 })
      .find((e) => e.action === "item.deleted" && e.entityId === item.id);
    expect(deleteEv).toBeTruthy();

    core.restoreFromTrash({ entityType: "item", id: item.id });
    const alreadyBackMsg = expectPlainError(() => core.undoEvent(deleteEv?.id ?? ""), "CONFLICT");
    expect(alreadyBackMsg).toBe(
      '"Paint the fence" was already restored, so there is nothing to undo.',
    );

    // Undo an update twice -> already undone
    core.updateItem(item.id, { title: "Paint the front fence" });
    const updEv = core
      .listEvents({ limit: 5 })
      .find((e) => e.action === "item.updated" && e.entityId === item.id);
    expect(updEv).toBeTruthy();
    core.undoEvent(updEv?.id ?? "");
    const alreadyUndoneMsg = expectPlainError(() => core.undoEvent(updEv?.id ?? ""), "CONFLICT");
    expect(alreadyUndoneMsg).toMatch(/already undone/i);

    // Undo a change on a deleted item -> plain message telling user to undo deletion first
    core.updateItem(item.id, { priority: "high" });
    const prioEv = core
      .listEvents({ limit: 5 })
      .find((e) => e.action === "item.updated" && e.entityId === item.id);
    core.deleteItem(item.id);
    const deletedEditMsg = expectPlainError(() => core.undoEvent(prioEv?.id ?? ""), "CONFLICT");
    expect(deletedEditMsg).toMatch(/Restore it from Trash first/i);

    // Undo deleting an item whose Space was deleted -> plain message telling user to restore Space first
    const delItemEv2 = core
      .listEvents({ limit: 5 })
      .find((e) => e.action === "item.deleted" && e.entityId === item.id);
    core.deleteSpace(space.id);
    const deletedSpaceMsg = expectPlainError(
      () => core.undoEvent(delItemEv2?.id ?? ""),
      "CONFLICT",
    );
    expect(deletedSpaceMsg).toMatch(/Restore the Space first/i);
  });

  it("uses one consistent Settings-aligned sentence when a module is off", () => {
    const { space } = core.createSpace({ name: "Books", template: "project" });

    core.setModuleConfig("habits", { globalMode: "disabled" });
    expect(expectPlainError(() => core.assertModuleEnabled("habits"), "MODULE_DISABLED")).toBe(
      "Habits is off. Turn it on in the app, under Settings → Modules.",
    );

    core.setModuleConfig("pages", { globalMode: "disabled" });
    const pagesOff = expectPlainError(() => core.assertModuleEnabled("pages"), "MODULE_DISABLED");
    expect(pagesOff).toBe("Pages is off. Turn it on in the app, under Settings → Modules.");
    expect(pagesOff).not.toContain("Pages & Daily Logs");

    core.setModuleConfig("pages", { globalMode: "per_space" });
    core.setModuleConfig("pages", { spaceId: space.id, enabled: false });
    expect(
      expectPlainError(() => core.assertModuleEnabled("pages", space.id), "MODULE_DISABLED"),
    ).toBe("Pages is off in Books. Turn it on in the app, under Books → Space settings → Modules.");

    core.setModuleConfig("calendar", { globalMode: "disabled" });
    expect(expectPlainError(() => core.exportCalendarIcs(), "MODULE_DISABLED")).toBe(
      "Calendar is off. Turn it on in the app, under Settings → Modules.",
    );
  });
});
