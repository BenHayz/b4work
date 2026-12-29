import type { Status } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../index.ts";

describe("the statuses of a Space", () => {
  const TODAY = "2026-12-22";
  let core: B4WorkCore;
  let spaceId: string;

  beforeEach(() => {
    core = new B4WorkCore(":memory:", { clock: () => new Date(`${TODAY}T10:00:00`) });
    spaceId = core.createSpace({ name: "Bakery", template: "project" }).space.id;
  });

  afterEach(() => core.close());

  const names = () => core.listStatuses(spaceId).map((status) => status.name);
  const start = () => core.listStatuses(spaceId).find((status) => status.isDefault)?.name;
  const status = (name: string) =>
    core.listStatuses(spaceId).find((each) => each.name === name) as Status;
  const add = (title: string, statusName: string) =>
    core.createItem({ spaceId, title, statusId: status(statusName).id });
  const statusOf = (itemId: string) =>
    core.getStatus(core.getItem(itemId)?.statusId ?? "")?.name ?? null;
  const undo = () => core.undoLatestUserAction()?.summary;
  const redo = () => core.redoLatestUserAction()?.summary;
  /** The latest change as people read it, such as "Kind: To do → Done". */
  const latest = () => {
    const entry = core.listHistory({ limit: 1 })[0];
    const changes = entry?.changes.map(
      ({ label, before, after }) => `${label}: ${before} → ${after}`,
    );
    return [entry?.summary, ...(changes ?? [])];
  };

  it("get a new one behind the others of its kind", () => {
    expect(names()).toEqual(["Backlog", "Todo", "In Progress", "Done", "Canceled"]);
    core.createStatus({ spaceId, name: "Review", group: "in_progress" });
    core.createStatus({ spaceId, name: "Someday", group: "backlog" });
    core.createStatus({ spaceId, name: "Duplicate", group: "canceled" });
    expect(names()).toEqual([
      "Backlog",
      "Someday",
      "Todo",
      "In Progress",
      "Review",
      "Done",
      "Canceled",
      "Duplicate",
    ]);
    expect(status("Review").color).toBe("#f59e0b");
    // A kind that isn't there yet
    const { space, statuses } = core.createSpace({ name: "Home", template: "blank" });
    expect(statuses.map(({ name }) => name)).toEqual(["Todo", "Doing", "Done"]);
    core.createStatus({ spaceId: space.id, name: "Ideas", group: "backlog" });
    expect(core.listStatuses(space.id).map(({ name }) => name)).toEqual([
      "Ideas",
      "Todo",
      "Doing",
      "Done",
    ]);
  });

  it("can be renamed, colored and moved, and all of it can be undone", () => {
    const { id } = status("In Progress");
    core.updateStatus(id, { name: "Baking", color: "#ec4899" });
    expect(latest()).toEqual([
      'Updated the status "Baking"',
      "Name: In Progress → Baking",
      "Color: Orange → Pink",
    ]);
    core.updateStatus(id, { position: 0 });
    expect(latest()).toEqual(['Moved the status "Baking"']);
    expect(names()).toEqual(["Baking", "Backlog", "Todo", "Done", "Canceled"]);
    core.updateStatus(id, { position: 99 });
    expect(names()).toEqual(["Backlog", "Todo", "Done", "Canceled", "Baking"]);

    undo();
    expect(names()).toEqual(["Baking", "Backlog", "Todo", "Done", "Canceled"]);
    undo();
    expect(names()).toEqual(["Backlog", "Todo", "Baking", "Done", "Canceled"]);
    expect(undo()).toBe('Updated the status "Baking"');
    expect(core.getStatus(id)).toMatchObject({ name: "In Progress", color: "#f59e0b" });
    redo();
    redo();
    expect(names()).toEqual(["Baking", "Backlog", "Todo", "Done", "Canceled"]);
  });

  it("log nothing when nothing is different", () => {
    const latestChange = () => core.listEvents({ limit: 1 })[0]?.seq;
    const before = latestChange();
    const { id, name, color, group } = status("Todo");
    core.updateStatus(id, { name, color, group, position: 1, isDefault: true });
    expect(latestChange()).toBe(before);
  });

  it("have one that new items start with, and only an open one can be it", () => {
    expect(start()).toBe("Todo");
    core.updateStatus(status("Backlog").id, { isDefault: true });
    expect(start()).toBe("Backlog");
    expect(latest()).toEqual([
      'Updated the status "Backlog"',
      "New items start with: Todo → Backlog",
    ]);
    expect(statusOf(core.createItem({ spaceId, title: "Buy flour" }).id)).toBe("Backlog");
    core.undoLatestUserAction();
    undo();
    expect(start()).toBe("Todo");

    const needsOne = 'New items start with "Todo". Choose another open status for that first.';
    expect(() => core.updateStatus(status("Todo").id, { isDefault: false })).toThrow(needsOne);
    expect(() => core.updateStatus(status("Todo").id, { group: "done" })).toThrow(needsOne);
    const shipped = { spaceId, name: "Shipped", group: "done", isDefault: true } as const;
    expect(() => core.createStatus(shipped)).toThrow("Choose another open status for that first.");
    expect(names()).not.toContain("Shipped");

    core.createStatus({ spaceId, name: "New", group: "todo", isDefault: true });
    expect(start()).toBe("New");
    undo();
    expect(start()).toBe("Todo");
    expect(names()).not.toContain("New");
  });

  it("change between open and done only while no item has them", () => {
    const { id } = status("In Progress");
    const item = add("Fix the oven", "In Progress");
    core.updateStatus(id, { group: "todo" });
    expect(latest()).toEqual(['Updated the status "In Progress"', "Kind: In progress → To do"]);
    expect(() => core.updateStatus(id, { group: "done" })).toThrow(
      `"In Progress" has 1 item, so it can't change between open and done. Delete it instead, and choose where its items go.`,
    );
    core.updateItem(item.id, { statusId: status("Todo").id });
    const change = () => core.listEvents({ limit: 1 })[0]?.id ?? "";
    core.updateStatus(id, { group: "done" });
    const becameDone = change();

    // Undoing the move of the item finishes it, as its status has become one for finished items
    const moved = core.listEvents({ limit: 5 }).find(({ entityId }) => entityId === item.id);
    core.undoEvent(moved?.id ?? "");
    expect(core.getItem(item.id)?.completedAt).toBeTruthy();
    expect(() => core.undoEvent(becameDone)).toThrow("can't change between open and done");
  });

  it("refuse changing between open, done, and canceled while active items have them", () => {
    const inProgress = status("In Progress");
    const done = status("Done");
    const canceled = status("Canceled");

    // 1. Open -> Canceled blocked when an active item uses the status
    const openItem = add("Knead dough", "In Progress");
    expect(() => core.updateStatus(inProgress.id, { group: "canceled" })).toThrow(
      `"In Progress" has 1 item, so it can't change between open and canceled. Delete it instead, and choose where its items go.`,
    );

    // 2. Canceled -> Open and Canceled -> Done blocked when an active item uses the status
    const canceledItem = add("Old menu", "Canceled");
    expect(() => core.updateStatus(canceled.id, { group: "todo" })).toThrow(
      `"Canceled" has 1 item, so it can't change between open and canceled. Delete it instead, and choose where its items go.`,
    );
    expect(() => core.updateStatus(canceled.id, { group: "in_progress" })).toThrow(
      "can't change between open and canceled",
    );
    expect(() => core.updateStatus(canceled.id, { group: "backlog" })).toThrow(
      "can't change between open and canceled",
    );
    expect(() => core.updateStatus(canceled.id, { group: "done" })).toThrow(
      `"Canceled" has 1 item, so it can't change between done and canceled. Delete it instead, and choose where its items go.`,
    );

    // 3. Done -> Canceled blocked when an active item uses the status
    const doneItem = add("Bake loaf", "Done");
    expect(() => core.updateStatus(done.id, { group: "canceled" })).toThrow(
      `"Done" has 1 item, so it can't change between done and canceled. Delete it instead, and choose where its items go.`,
    );

    // 4. Moving active items off the statuses allows regrouping, handles trashed items, and still guards Undo
    core.deleteItem(doneItem.id);
    core.updateItem(canceledItem.id, { statusId: status("Todo").id });
    core.updateItem(openItem.id, { statusId: status("Todo").id });

    // Changing Done -> Canceled with a trashed done item clears its completedAt and restores it on Undo
    core.updateStatus(done.id, { group: "canceled" });
    expect(core.getStatus(done.id)?.group).toBe("canceled");
    core.restoreFromTrash({ entityType: "item", id: doneItem.id });
    expect(core.getItem(doneItem.id)?.completedAt).toBeNull();
    core.deleteItem(doneItem.id);
    // Re-check empty status flipping Open <-> Canceled and guarding Undo when a new active item lands on it
    core.updateStatus(inProgress.id, { group: "canceled" });
    const flippedEventId = core.listEvents({ limit: 1 })[0]?.id ?? "";
    const nowCanceled = add("Dropped idea", "In Progress");
    expect(() => core.undoEvent(flippedEventId)).toThrow("can't change between open and canceled");
    core.updateItem(nowCanceled.id, { statusId: status("Todo").id });
    core.undoEvent(flippedEventId);
    expect(core.getStatus(inProgress.id)?.group).toBe("in_progress");
  });

  describe("when one is removed", () => {
    it("give its items another one, and an undo brings all of it back", () => {
      core.createStatus({ spaceId, name: "Sold", group: "done" });
      const [bread, cake] = [add("Bread", "Sold"), add("Cake", "Sold")];
      core.updateItem(bread.id, { completedAt: "2026-12-01T09:00:00.000Z" });
      const order = names();

      const { batchId } = core.deleteStatus(status("Sold").id, status("Todo").id);
      expect(names()).toEqual(["Backlog", "Todo", "In Progress", "Done", "Canceled"]);
      expect([bread, cake].map(({ id }) => statusOf(id))).toEqual(["Todo", "Todo"]);
      expect(core.getItem(bread.id)?.completedAt).toBeNull();
      // What happened is in the history of each item
      expect(core.getItemTimeline(cake.id).entries.at(-1)).toMatchObject({
        changes: [{ label: "Status", after: "Todo" }],
      });

      const undone = core.undoBatch(batchId);
      expect(names()).toEqual(order);
      expect([bread, cake].map(({ id }) => statusOf(id))).toEqual(["Sold", "Sold"]);
      expect(core.getItem(bread.id)?.completedAt).toBe("2026-12-01T09:00:00.000Z");

      core.redoUndoBatch(undone.undoBatchId ?? "");
      expect(names()).not.toContain("Sold");
      expect(statusOf(bread.id)).toBe("Todo");
    });

    it("are described by that, and not by the first item it was taken off", () => {
      add("Bread", "Backlog");
      add("Cake", "Backlog");
      core.deleteStatus(status("Backlog").id, status("Todo").id);
      expect(core.listBatches({ limit: 1 })[0]?.summary).toBe('Deleted the status "Backlog"');
      expect(undo()).toBe('Deleted the status "Backlog"');
      expect(redo()).toBe('Deleted the status "Backlog"');
      expect(names()).not.toContain("Backlog");
    });

    it("start new items with another open one, until it is back", () => {
      const { batchId } = core.deleteStatus(status("Todo").id, status("Done").id);
      expect(start()).toBe("Backlog");
      core.undoBatch(batchId);
      expect(start()).toBe("Todo");
      expect(names()).toEqual(["Backlog", "Todo", "In Progress", "Done", "Canceled"]);
    });

    it("choose one of the same kind, and ask when there is none", () => {
      core.createStatus({ spaceId, name: "Review", group: "in_progress" });
      const review = add("Taste it", "Review");
      core.deleteStatus(status("Review").id);
      expect(statusOf(review.id)).toBe("In Progress");

      add("Old recipe", "Canceled");
      add("Older recipe", "Canceled");
      expect(() => core.deleteStatus(status("Canceled").id)).toThrow(
        'Choose another status for the 2 items with the status "Canceled".',
      );
      core.deleteStatus(status("Canceled").id, status("Backlog").id);
      expect(names()).not.toContain("Canceled");
    });

    it("finish its items when they go to one for finished items", () => {
      const waiting = add("Call the baker", "In Progress");
      core.updateItem(waiting.id, { waitingOn: "other", waitingNote: "Prices" });
      const weekly = core.createItem({
        spaceId,
        title: "Clean the oven",
        statusId: status("Todo").id,
        scheduledFor: TODAY,
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });

      const { batchId } = core.deleteStatus(status("Todo").id, status("Done").id);
      expect(core.getItem(weekly.id)?.completedAt).toBeTruthy();
      const next = core
        .listItems({ spaceId, includeCompleted: false })
        .filter(({ title }) => title === "Clean the oven");
      expect(next).toMatchObject([{ scheduledFor: "2026-12-29", completedAt: null }]);
      expect(statusOf(next[0]?.id ?? "")).toBe("Backlog");

      core.deleteStatus(status("In Progress").id, status("Done").id);
      expect(core.getItem(waiting.id)).toMatchObject({ waitingOn: null, waitingNote: null });
      expect(core.getItem(waiting.id)?.completedAt).toBeTruthy();
      undo();
      expect(core.getItem(waiting.id)).toMatchObject({ waitingOn: "other", completedAt: null });

      core.undoBatch(batchId);
      expect(statusOf(weekly.id)).toBe("Todo");
      expect(
        core
          .listItems({ spaceId })
          .map(({ title }) => title)
          .sort(),
      ).toEqual(["Call the baker", "Clean the oven"]);
    });

    it("take along what is in the trash, which can still be restored", () => {
      const item = add("Bread", "Done");
      core.deleteItem(item.id);
      core.deleteStatus(status("Done").id, status("Todo").id);
      core.restoreFromTrash({ entityType: "item", id: item.id });
      expect(statusOf(item.id)).toBe("Todo");
      expect(core.getItem(item.id)?.completedAt).toBeNull();
    });

    it("refuse to go without an open one", () => {
      core.deleteStatus(status("Backlog").id);
      core.deleteStatus(status("In Progress").id);
      expect(() => core.deleteStatus(status("Todo").id, status("Done").id)).toThrow(
        '"Todo" is the only open status. Add another one first.',
      );
      expect(() => core.deleteStatus(status("Done").id, "somewhere-else")).toThrow(
        `The status "somewhere-else" isn't one of this Space's other statuses.`,
      );
    });

    it("say so when an older change of an item can't find it any more", () => {
      const item = add("Bread", "Backlog");
      core.updateItem(item.id, { statusId: status("Todo").id });
      const moved = core.listEvents({ limit: 1 })[0]?.id ?? "";
      core.deleteStatus(status("Backlog").id);
      expect(() => core.undoEvent(moved)).toThrow(
        "Can't undo this: the status it had before is gone.",
      );
    });
  });

  it("lose a new one again with an undo, unless items have it by now", () => {
    const review = core.createStatus({ spaceId, name: "Review", group: "in_progress" });
    const added = core.listEvents({ limit: 1 })[0]?.id ?? "";
    core.updateStatus(review.id, { name: "Tasting", position: 0 });
    const item = add("Bread", "Tasting");
    expect(() => core.undoEvent(added)).toThrow(
      'Can\'t undo this: 1 item has the status "Tasting" now.',
    );

    core.updateItem(item.id, { statusId: status("Todo").id });
    const { id: undoId } = core.undoEvent(added);
    expect(names()).toEqual(["Backlog", "Todo", "In Progress", "Done", "Canceled"]);
    // It comes back as it was last
    core.undoEvent(undoId);
    expect(names()[0]).toBe("Tasting");
  });

  it("keep a later change when an earlier one is undone", () => {
    const { id } = status("Todo");
    core.updateStatus(id, { name: "Next" });
    const renamed = core.listEvents({ limit: 1 })[0]?.id ?? "";
    core.updateStatus(id, { name: "Up next" });
    expect(() => core.undoEvent(renamed)).toThrow(
      `Can't undo this: "Name" on "Up next" was changed again later. Undo that first.`,
    );
    core.updateStatus(status("Backlog").id, { position: 4 });
    undo();
    undo();
    expect(core.getStatus(id)?.name).toBe("Next");
  });

  it("are not for agents to change", () => {
    const agent = { actor: { type: "agent", id: "claude-code" } } as const;
    const { id } = status("Todo");
    const refusal = "Agents can't change the statuses of a Space";
    expect(() => core.createStatus({ spaceId, name: "Mine", group: "todo" }, agent)).toThrow(
      refusal,
    );
    expect(() => core.updateStatus(id, { name: "Mine" }, agent)).toThrow(refusal);
    expect(() => core.deleteStatus(id, null, agent)).toThrow(refusal);
  });
});

describe("the custom fields of a Space", () => {
  let core: B4WorkCore;
  let spaceId = "";
  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    spaceId = core.createSpace({ name: "Bakery", template: "project" }).space.id;
  });
  afterEach(() => core.close());

  const add = (label: string) => core.createFieldDefinition({ spaceId, label, type: "text" });
  const labels = () => core.listFieldDefinitions(spaceId).map(({ label }) => label);

  it("can be moved, and come back to their old place after an undo", () => {
    const [cost, size, link] = [add("Cost"), add("Size"), add("Link")];

    core.updateFieldDefinition(link.id, { position: 0 });
    expect(labels()).toEqual(["Link", "Cost", "Size"]);
    expect(core.listEvents({ limit: 1 })[0]?.summary).toBe('Moved the field "Link"');
    core.undoLatestUserAction();
    expect(labels()).toEqual(["Cost", "Size", "Link"]);

    core.deleteFieldDefinition(cost.id);
    core.deleteFieldDefinition(size.id);
    core.undoLatestUserAction();
    expect(labels()).toEqual(["Size", "Link"]);
    core.undoLatestUserAction();
    expect(labels()).toEqual(["Cost", "Size", "Link"]);
  });

  it("have a name that no other one has, and a key that they keep", () => {
    const [size, big, heavy] = [add("Size"), add("大きさ"), add("重さ")];
    expect(size.key).toBe("size");
    expect(big.key).toMatch(/^f_[0-9a-f]{8}$/);
    expect(heavy.key).toMatch(/^f_[0-9a-f]{8}$/);
    expect(big.key).not.toBe(heavy.key);
    expect(() => add("SIZE")).toThrow('There is already a field "Size"');
    const rename = (label: string) => core.updateFieldDefinition(size.id, { label });
    expect(() => rename("重さ")).toThrow('There is already a field "重さ"');

    // What items have under a key stays with the field that had another name
    expect(rename("Effort").key).toBe("size");
    expect(add("Size").key).toBe("size_2");
  });
});
