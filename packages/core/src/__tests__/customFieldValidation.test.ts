import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { CommandRegistry } from "../commands.ts";
import { validateCustomFieldValue } from "../customFields.ts";
import { B4WorkError } from "../errors.ts";

describe("SSOT custom field type validation across createItem, updateItem, fields.set_values, and plans", () => {
  let core: B4WorkCore;
  let commands: CommandRegistry;
  let spaceId: string;

  beforeEach(() => {
    core = new B4WorkCore(":memory:", { clock: () => new Date("2026-12-24T10:00:00") });
    commands = new CommandRegistry(core);
    spaceId = core.createSpace({ name: "Studio", template: "project" }).space.id;

    core.createFieldDefinition({ spaceId, key: "done_flag", label: "Checked", type: "checkbox" });
    core.createFieldDefinition({ spaceId, key: "budget", label: "Budget", type: "number" });
    core.createFieldDefinition({ spaceId, key: "stars", label: "Stars", type: "rating" });
    core.createFieldDefinition({ spaceId, key: "target_on", label: "Target on", type: "date" });
    core.createFieldDefinition({
      spaceId,
      key: "tier",
      label: "Tier",
      type: "select",
      options: ["Small", "Medium", "Large"],
    });
    core.createFieldDefinition({ spaceId, key: "site", label: "Site", type: "url" });
    core.createFieldDefinition({ spaceId, key: "summary", label: "Summary", type: "text" });
  });

  afterEach(() => core.close());

  const invalidCases: ReadonlyArray<[Record<string, unknown>, string]> = [
    [{ done_flag: "true" }, '"Checked" is true or false.'],
    [{ done_flag: 1 }, '"Checked" is true or false.'],
    [{ budget: "42" }, '"Budget" is a number.'],
    [{ budget: Number.NaN }, '"Budget" is a number.'],
    [{ budget: Number.POSITIVE_INFINITY }, '"Budget" is a number.'],
    [{ stars: 0 }, '"Stars" is a number from 1 to 5.'],
    [{ stars: 6 }, '"Stars" is a number from 1 to 5.'],
    [{ stars: 2.5 }, '"Stars" is a number from 1 to 5.'],
    [{ stars: "4" }, '"Stars" is a number from 1 to 5.'],
    [{ target_on: "2026-02-31" }, '"Target on" is a date, such as 2026-12-24.'],
    [{ target_on: "today" }, '"Target on" is a date, such as 2026-12-24.'],
    [{ target_on: 20261224 }, '"Target on" is a date, such as 2026-12-24.'],
    [{ tier: "Huge" }, 'There is no option called "Huge" for "Tier". Use Small, Medium, or Large.'],
    [{ tier: "" }, 'There is no option called "" for "Tier". Use Small, Medium, or Large.'],
    [{ tier: 1 }, 'There is no option called "1" for "Tier". Use Small, Medium, or Large.'],
    [{ site: 123 }, '"Site" is a text.'],
    [{ summary: { nested: true } }, '"Summary" is a text.'],
  ];

  function expectValidationError(fn: () => unknown, expectedMessage: string): void {
    try {
      fn();
      throw new Error(`Expected B4WorkError(VALIDATION) with "${expectedMessage}"`);
    } catch (err) {
      expect(err).toBeInstanceOf(B4WorkError);
      expect((err as B4WorkError).code).toBe("VALIDATION");
      expect((err as B4WorkError).message).toBe(expectedMessage);
    }
  }

  it("rejects malformed values in createItem, updateItem, fields.set_values, proposals, and items.create_plan", () => {
    const existing = core.createItem({ spaceId, title: "Baseline item" });

    for (const [badFields, message] of invalidCases) {
      expectValidationError(
        () => core.createItem({ spaceId, title: "Bad create", fields: badFields }),
        message,
      );
      expectValidationError(() => core.updateItem(existing.id, { fields: badFields }), message);
      expectValidationError(
        () => commands.execute("fields.set_values", { id: existing.id, fields: badFields }),
        message,
      );
      expectValidationError(
        () =>
          commands.validateProposalCommand("fields.set_values", {
            id: existing.id,
            fields: badFields,
          }),
        message,
      );
      expectValidationError(
        () =>
          commands.validateProposalCommand("items.create", {
            spaceId,
            title: "Bad proposal create",
            fields: badFields,
          }),
        message,
      );
      expectValidationError(
        () =>
          commands.validateProposalCommand("items.update", {
            id: existing.id,
            fields: badFields,
          }),
        message,
      );
      expectValidationError(
        () =>
          commands.execute("items.create_plan", {
            items: [{ key: "k1", spaceId, title: "Bad plan", fields: badFields }],
          }),
        message,
      );
    }

    // Nothing corrupted was written onto the existing item
    expect(core.getItem(existing.id)?.fields).toEqual({});
  });

  it("accepts valid values, canonicalizes select options and text/url fields, and supports null clearing", () => {
    const created = core.createItem({
      spaceId,
      title: "Valid item",
      fields: {
        done_flag: true,
        budget: 150.5,
        stars: 5,
        target_on: "2026-12-24",
        tier: "medium",
        site: "  https://example.com/a\n",
        summary: "Line 1\r\nLine 2",
        // Null on create is cleanly omitted instead of storing null
        cleared_key: null,
      },
    });
    expect(created.fields).toEqual({
      done_flag: true,
      budget: 150.5,
      stars: 5,
      target_on: "2026-12-24",
      tier: "Medium",
      site: "https://example.com/a",
      summary: "Line 1\nLine 2",
    });

    // Clearing fields via null works through updateItem and fields.set_values
    const afterUpdate = core.updateItem(created.id, {
      fields: { budget: null, tier: "large", stars: 3 },
    });
    expect(afterUpdate.fields.budget).toBeUndefined();
    expect(afterUpdate.fields.tier).toBe("Large");
    expect(afterUpdate.fields.stars).toBe(3);

    const afterCommand = commands.execute("fields.set_values", {
      id: created.id,
      fields: { done_flag: false, target_on: null, site: null },
    }) as { fields: Record<string, unknown> };
    expect(afterCommand.fields.done_flag).toBe(false);
    expect(afterCommand.fields.target_on).toBeUndefined();
    expect(afterCommand.fields.site).toBeUndefined();
  });

  it("preserves untouched stashed keys from another Space and validates against destination Space on combined moves", () => {
    const otherSpace = core.createSpace({ name: "Workshop", template: "project" }).space;
    const otherCount = core.createFieldDefinition({
      spaceId: otherSpace.id,
      key: "pieces",
      label: "Pieces",
      type: "number",
    });

    const item = core.createItem({
      spaceId,
      title: "Cross-space item",
      fields: { budget: 90, tier: "Small" },
    });

    // Move to Workshop -> Studio's fields are stashed under ~<spaceId>:<key>
    const moved = core.updateItem(item.id, { spaceId: otherSpace.id });
    expect(moved.fields[`~${spaceId}:budget`]).toBe(90);
    expect(moved.fields[`~${spaceId}:tier`]).toBe("Small");

    // Updating Workshop's field validates Workshop's type and keeps Studio's stashed keys intact
    expectValidationError(
      () => core.updateItem(item.id, { fields: { [otherCount.key]: "five" } }),
      '"Pieces" is a number.',
    );
    const updatedInOther = core.updateItem(item.id, { fields: { [otherCount.key]: 5 } });
    expect(updatedInOther.fields[otherCount.key]).toBe(5);
    expect(updatedInOther.fields[`~${spaceId}:budget`]).toBe(90);

    // Combined move + field edit validates against destination Space's definitions
    expectValidationError(
      () => core.updateItem(item.id, { spaceId, fields: { budget: "bad" } }),
      '"Budget" is a number.',
    );
    const movedBack = core.updateItem(item.id, { spaceId, fields: { budget: 120 } });
    expect(movedBack.fields.budget).toBe(120);
    expect(movedBack.fields.tier).toBe("Small");
    expect(movedBack.fields[`~${otherSpace.id}:pieces`]).toBe(5);
  });

  it("still allows duplicating and completing recurring items whose select option was later removed", () => {
    const tierDef = core.listFieldDefinitions(spaceId).find((d) => d.key === "tier");
    expect(tierDef).toBeTruthy();

    const repeating = core.createItem({
      spaceId,
      title: "Monthly audit",
      scheduledFor: "2026-12-24",
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
      fields: { tier: "Medium" },
    });

    // Later the user removes "Medium" from the select field's options
    core.updateFieldDefinition(tierDef?.id ?? "", { options: ["Small", "Large"] });

    // Duplicate and complete-spawn must still succeed without throwing VALIDATION
    const dup = core.duplicateItem({ id: repeating.id, includeSubtasks: true });
    expect(dup.item.fields.tier).toBe("Medium");

    core.updateItem(repeating.id, { completedAt: "2026-12-24T12:00:00.000Z" });
    const next = core
      .listItems({ spaceId, includeCompleted: false })
      .find((i) => i.id !== dup.item.id && i.title === "Monthly audit");
    expect(next?.fields.tier).toBe("Medium");
  });

  it("validates select fields with empty options cleanly via validateCustomFieldValue", () => {
    expectValidationError(
      () => validateCustomFieldValue({ label: "Empty", type: "select", options: [] }, "Alpha"),
      'There is no option called "Alpha" for "Empty". There are none yet.',
    );
  });
});
