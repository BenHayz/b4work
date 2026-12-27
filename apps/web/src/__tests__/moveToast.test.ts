import { describe, expect, it } from "vitest";
import {
  formatDetachedFromParents,
  formatExternalLinkedPagesWarning,
  formatMoveItemToast,
  formatStayedBehind,
} from "../lib/moveToast.ts";

describe("moveToast formatting", () => {
  it("formats moved page and subtask counts cleanly", () => {
    expect(
      formatMoveItemToast({
        title: "Measure the rooms",
        targetSpaceName: "New flat",
        movedPagesCount: 1,
      }),
    ).toBe('Moved "Measure the rooms" and its page to New flat');

    expect(
      formatMoveItemToast({
        title: "Measure the rooms",
        targetSpaceName: "New flat",
        movedPagesCount: 2,
      }),
    ).toBe('Moved "Measure the rooms" and 2 pages to New flat');

    expect(
      formatMoveItemToast({
        title: "Plan the party",
        targetSpaceName: "Garden",
        affectedSubtasks: 2,
      }),
    ).toBe('Moved "Plan the party" and its 2 subtasks to Garden');

    expect(
      formatMoveItemToast({
        title: "Plan the party",
        targetSpaceName: "Garden",
        affectedSubtasks: 2,
        movedPagesCount: 3,
      }),
    ).toBe('Moved "Plan the party", 2 subtasks, and 3 pages to Garden');

    expect(
      formatMoveItemToast({
        title: "Measure the rooms",
        targetSpaceName: null,
        movedPagesCount: 1,
      }),
    ).toBe('Took "Measure the rooms" and its page out of its Space');

    expect(
      formatMoveItemToast({
        title: "Buy the paint",
        targetSpaceName: "Shop",
        detachedFromParentTitle: "Paint the fence",
      }),
    ).toBe('Moved "Buy the paint" to Shop. It is no longer a subtask of "Paint the fence".');

    expect(
      formatMoveItemToast({
        title: "Buy the paint",
        targetSpaceName: null,
        detachedFromParentTitle: "Paint the fence",
      }),
    ).toBe(
      'Took "Buy the paint" out of its Space. It is no longer a subtask of "Paint the fence".',
    );

    expect(formatDetachedFromParents(["Paint the fence"], 1)).toBe(
      'It is no longer a subtask of "Paint the fence".',
    );
    expect(formatDetachedFromParents(["Paint the fence"], 2)).toBe(
      'No longer subtasks of "Paint the fence".',
    );
    expect(formatDetachedFromParents(["Paint the fence", "Fix the gate"], 2)).toBe(
      'No longer subtasks of "Paint the fence" and "Fix the gate".',
    );
    expect(formatDetachedFromParents([], 1)).toBeNull();
  });

  it("formats dropped labels and cycles in plain English", () => {
    expect(
      formatMoveItemToast({
        title: "Order flour",
        targetSpaceName: "Pantry",
        oldSpaceName: "Bakery",
        droppedLabels: ["oven"],
        droppedCycleName: "January",
      }),
    ).toBe(
      'Moved "Order flour" to Pantry. The label "oven" and the cycle "January" stayed in Bakery.',
    );

    expect(formatStayedBehind(["oven"], [], "Bakery")).toBe('The label "oven" stayed in Bakery.');
    expect(formatStayedBehind(["oven", "pastry"], [], "Bakery")).toBe(
      'The labels "oven" and "pastry" stayed in Bakery.',
    );
    expect(formatStayedBehind(["oven", "pastry", "bulk"], [], "Bakery")).toBe(
      'The labels "oven", "pastry", and "bulk" stayed in Bakery.',
    );
    expect(formatStayedBehind([], ["January"], "Bakery")).toBe(
      'The cycle "January" stayed in Bakery.',
    );
    expect(formatStayedBehind([], ["January", "February"], "Bakery")).toBe(
      'The cycles "January" and "February" stayed in Bakery.',
    );
    expect(formatStayedBehind(["oven"], [], null, { multipleSpaces: true })).toBe(
      'The label "oven" stayed in their previous Spaces.',
    );
    expect(formatStayedBehind([], [], "Bakery")).toBeNull();
  });

  it("formats Space deletion warnings for external linked pages", () => {
    expect(
      formatExternalLinkedPagesWarning({
        spaceId: "new",
        spaceName: "New flat",
        pageCount: 1,
        itemCount: 1,
      }),
    ).toBe("1 page belongs to an item in New flat.");

    expect(
      formatExternalLinkedPagesWarning({
        spaceId: "new",
        spaceName: "New flat",
        pageCount: 2,
        itemCount: 1,
      }),
    ).toBe("2 pages belong to an item in New flat.");

    expect(
      formatExternalLinkedPagesWarning({
        spaceId: "kitchen",
        spaceName: "Kitchen",
        pageCount: 3,
        itemCount: 2,
      }),
    ).toBe("3 pages belong to items in Kitchen.");

    expect(
      formatExternalLinkedPagesWarning({
        spaceId: null,
        spaceName: null,
        pageCount: 1,
        itemCount: 1,
      }),
    ).toBe("1 page belongs to an item with no Space.");
  });

  it("includes repeat-ended notice on move toasts when endedRepeat is reported (#32)", () => {
    expect(
      formatMoveItemToast({
        title: "Water the plants",
        targetSpaceName: "Blank",
        endedRepeat: true,
        endedRepeatCount: 1,
      }),
    ).toBe('Moved "Water the plants" to Blank. It won\'t come back.');

    // Moving an already-canceled item (archivedBecauseNoCanceledStatus without endedRepeat) does NOT claim it ended again
    expect(
      formatMoveItemToast({
        title: "Water the plants",
        targetSpaceName: "Blank",
        archivedBecauseNoCanceledStatus: true,
      }),
    ).toBe('Moved "Water the plants" to Blank. Archived it because Blank has no canceled status.');
  });
});
