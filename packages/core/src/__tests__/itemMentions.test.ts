import { formatItemMention } from "@b4work/contracts/itemMentions";
import { searchWords } from "@b4work/contracts/searchWords";
import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport } from "../backup.ts";
import { excerptAroundItemMention, excerptAroundLink, excerptAroundWords } from "../excerpts.ts";
import { commitWorkspaceImport, previewWorkspaceImport } from "../importer.ts";

describe("Item mentions: import preservation/remapping, dangling warnings, backlinks, and excerpts", () => {
  it("preserves both b4work://item/<id> and legacy task:<prefix> mentions on clean import into an empty DB with zero broken mentions", () => {
    const src = new B4WorkCore(":memory:");
    const dst = new B4WorkCore(":memory:");
    try {
      const roof = src.createSpace({ name: "Roof", template: "project" });
      src.setModuleConfig("pages", { spaceId: roof.space.id, enabled: true });

      const quote = src.createItem({
        spaceId: roof.space.id,
        title: "Ask for a second quote",
      });
      const tiles = src.createItem({
        spaceId: roof.space.id,
        title: "Order the tiles",
        description: `Red ones. First ${formatItemMention(quote.title, quote.id)}, then these.`,
      });
      const inspect = src.createItem({
        spaceId: roof.space.id,
        title: "Check flashing",
        description: `Wait for \`task:${quote.id.slice(0, 8)}\` before starting.`,
      });
      src.createItemComment({
        itemId: tiles.id,
        kind: "note",
        body: `Confirmed with roofer after \`task:${quote.id.slice(0, 8)}\`.`,
      });
      const page = src.createPage({
        spaceId: roof.space.id,
        title: "Meeting with the roofer",
        contentMd: `- [ ] Ask for a second quote ${formatItemMention(quote.title, quote.id)}\n- [ ] Also \`task:${tiles.id.slice(0, 8)}\``,
      });

      const exported = JSON.stringify(buildWorkspaceJsonExport(src));

      const preview = previewWorkspaceImport(dst, { format: "b4work_json", content: exported });
      expect(preview.unresolvedItemMentions).toBeUndefined();
      expect(preview.warnings).toEqual([]);

      const committed = commitWorkspaceImport(dst, { format: "b4work_json", content: exported });
      expect(committed.warnings).toEqual([]);

      // All item IDs preserved verbatim!
      expect(dst.getItem(quote.id)?.title).toBe("Ask for a second quote");
      expect(dst.getItem(tiles.id)?.description).toBe(tiles.description);
      expect(dst.getItem(inspect.id)?.description).toBe(inspect.description);
      expect(dst.getPage(page.id)?.contentMd).toBe(page.contentMd);

      // Backlinks on the imported quote item find page + both mentioning items (no broken mentions!)
      const backlinks = dst.getItemBacklinks(quote.id).backlinks;
      expect(backlinks.map((b) => `${b.entityType}:${b.title}`).sort()).toEqual([
        "item:Check flashing",
        "item:Order the tiles",
        "page:Meeting with the roofer",
      ]);
    } finally {
      src.close();
      dst.close();
    }
  });

  it("rewrites colliding item IDs across pages, item notes, comments, page templates, and item templates on import", () => {
    const src = new B4WorkCore(":memory:");
    const dst = new B4WorkCore(":memory:");
    try {
      const roof = src.createSpace({ name: "Roof", template: "project" });
      src.setModuleConfig("pages", { spaceId: roof.space.id, enabled: true });

      const collidingId = "2a1ced57-1111-4000-8000-000000000001";
      const quote = src.createItem({
        id: collidingId,
        spaceId: roof.space.id,
        title: "Ask for a second quote",
      });
      const tiles = src.createItem({
        spaceId: roof.space.id,
        title: "Order the tiles",
        description: `First ${formatItemMention(quote.title, quote.id)} and legacy \`task:2a1ced57\`.`,
      });
      const watcher = src.createItem({
        spaceId: roof.space.id,
        title: "Schedule delivery",
      });
      src.createItemComment({
        itemId: watcher.id,
        kind: "note",
        body: `Depends on ${formatItemMention(quote.title, "2a1ced57")} and \`task:2a1ced57\`.`,
      });
      const page = src.createPage({
        spaceId: roof.space.id,
        title: "Meeting with the roofer",
        contentMd: `Follow up: ${formatItemMention(quote.title, quote.id)} (\`task:2a1ced57\`)`,
      });
      src.createUserPageTemplate({
        name: "Roofer follow-up",
        description: "Template with item mention",
        icon: "file-text",
        contentMd: `Checklist: ${formatItemMention(quote.title, quote.id)} & \`task:2a1ced57\``,
      });
      src.createSpaceItemTemplate({
        spaceId: roof.space.id,
        name: "Roof order",
        title: "Roof order",
        description: `Check ${formatItemMention(quote.title, quote.id)} and \`task:2a1ced57\`.`,
        subtasks: ["Confirm `task:2a1ced57`"],
      });

      const exported = JSON.stringify(buildWorkspaceJsonExport(src));

      // Pre-populate target DB with an UNRELATED item occupying the exact same ID!
      const otherSpace = dst.createSpace({ name: "Garden", template: "project" });
      dst.createItem({
        id: collidingId,
        spaceId: otherSpace.space.id,
        title: "Prune the apple tree",
      });

      const preview = previewWorkspaceImport(dst, { format: "b4work_json", content: exported });
      // Colliding item MUST be imported (not skipped as alreadyPresent!) and mentions resolve cleanly
      expect(preview.counts.items).toBe(3);
      expect(preview.alreadyPresent).toBeUndefined();
      expect(preview.unresolvedItemMentions).toBeUndefined();

      const committed = commitWorkspaceImport(dst, { format: "b4work_json", content: exported });
      expect(committed.created.items).toBe(3);

      // Existing unrelated item at collidingId is untouched
      expect(dst.getItem(collidingId)?.title).toBe("Prune the apple tree");

      // Imported "Ask for a second quote" received a brand-new ID
      const importedQuote = dst
        .listItems({ titleContains: "Ask for a second quote", includeCompleted: true })
        .find((i) => i.title === "Ask for a second quote");
      expect(importedQuote).toBeDefined();
      if (!importedQuote) throw new Error("Expected imported quote");
      expect(importedQuote.id).not.toBe(collidingId);
      const newId = importedQuote.id;
      const newPrefix = newId.slice(0, 8);

      // 1. Item description rewritten
      const importedTiles = dst.getItem(tiles.id);
      expect(importedTiles?.description).toBe(
        `First [Ask for a second quote](b4work://item/${newId}) and legacy \`task:${newPrefix}\`.`,
      );
      // 2. Comment rewritten
      const importedComments = dst.listItemComments(watcher.id);
      expect(importedComments[0]?.body).toBe(
        `Depends on [Ask for a second quote](b4work://item/${newId}) and \`task:${newPrefix}\`.`,
      );
      // 3. Page rewritten
      expect(dst.getPage(page.id)?.contentMd).toBe(
        `Follow up: [Ask for a second quote](b4work://item/${newId}) (\`task:${newPrefix}\`)`,
      );
      // 4. Page template rewritten
      const pageTpl = dst.listUserPageTemplates().find((t) => t.name === "Roofer follow-up");
      expect(pageTpl?.contentMd).toBe(
        `Checklist: [Ask for a second quote](b4work://item/${newId}) & \`task:${newPrefix}\``,
      );
      // 5. Space item template rewritten (description & subtasks)
      const importedRoof = dst.listSpaces().find((s) => s.name === "Roof");
      expect(importedRoof).toBeDefined();
      if (!importedRoof) throw new Error("Expected imported Roof space");
      const itemTpls = dst.listSpaceItemTemplates(importedRoof.id);
      expect(itemTpls[0]?.description).toBe(
        `Check [Ask for a second quote](b4work://item/${newId}) and \`task:${newPrefix}\`.`,
      );
      expect(itemTpls[0]?.subtasks).toEqual([`Confirm \`task:${newPrefix}\``]);

      // Backlinks on the remapped quote item find page, notes, and comment!
      const remappedBacklinks = dst.getItemBacklinks(newId).backlinks;
      expect(remappedBacklinks.map((b) => `${b.entityType}:${b.title}`).sort()).toEqual([
        "item:Order the tiles",
        "item:Schedule delivery",
        "page:Meeting with the roofer",
      ]);
      // And the colliding unrelated item has ZERO bogus backlinks!
      expect(dst.getItemBacklinks(collidingId).backlinks).toEqual([]);
    } finally {
      src.close();
      dst.close();
    }
  });

  it("leaves dangling item mentions untouched and reports how many are unresolved in preview and commit", () => {
    const src = new B4WorkCore(":memory:");
    const dst = new B4WorkCore(":memory:");
    try {
      const existingInTarget = dst.createItem({ title: "Already in target" });

      const roof = src.createSpace({ name: "Roof", template: "project" });
      src.setModuleConfig("pages", { spaceId: roof.space.id, enabled: true });
      const tiles = src.createItem({
        spaceId: roof.space.id,
        title: "Order the tiles",
        description: `Missing [Old quote](b4work://item/deadbeef) and legacy \`task:cafe0123\`, plus live ${formatItemMention(existingInTarget.title, existingInTarget.id)}.`,
      });

      const exported = JSON.stringify(buildWorkspaceJsonExport(src));

      const preview = previewWorkspaceImport(dst, { format: "b4work_json", content: exported });
      expect(preview.unresolvedItemMentions).toBe(2);
      expect(preview.warnings.some((w) => w.includes("2 item mentions"))).toBe(true);

      const committed = commitWorkspaceImport(dst, { format: "b4work_json", content: exported });
      expect(committed.warnings.some((w) => w.includes("2 item mentions"))).toBe(true);
      // Mentions are left untouched
      expect(dst.getItem(tiles.id)?.description).toBe(tiles.description);
    } finally {
      src.close();
      dst.close();
    }
  });

  it("finds item backlinks across pages, other item notes, and comments (both formats) with readable excerpts", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const roof = core.createSpace({ name: "Roof", template: "project" });
      core.setModuleConfig("pages", { spaceId: roof.space.id, enabled: true });

      const quote = core.createItem({
        spaceId: roof.space.id,
        title: "Ask for a second quote",
        description: "Self mention `task:should-ignore`",
      });
      // Self-mention in own description should NOT appear in backlinks
      core.updateItem(quote.id, {
        description: `Self ${formatItemMention(quote.title, quote.id)}`,
      });
      core.createItemComment({
        itemId: quote.id,
        kind: "note",
        body: `Self comment \`task:${quote.id.slice(0, 8)}\``,
      });

      const tiles = core.createItem({
        spaceId: roof.space.id,
        title: "Order the tiles",
        description: `Red ones. First \`task:${quote.id.slice(0, 8)}\`, then these.`,
      });
      const gutter = core.createItem({
        spaceId: roof.space.id,
        title: "Clean the gutters",
      });
      core.createItemComment({
        itemId: gutter.id,
        kind: "note",
        body: `Do this after ${formatItemMention(quote.title, quote.id.slice(0, 8))}.`,
      });
      const meeting = core.createPage({
        spaceId: roof.space.id,
        title: "Meeting with the roofer",
        contentMd: `- [ ] Ask for a second quote ${formatItemMention(quote.title, quote.id)}`,
      });
      // Code block mention should NOT count as a backlink
      core.createPage({
        spaceId: roof.space.id,
        title: "Code example",
        contentMd: `\`\`\`\n${formatItemMention(quote.title, quote.id)}\n\`\`\``,
      });

      const { backlinks } = core.getItemBacklinks(quote.id);
      expect(backlinks).toHaveLength(3);

      const pageHit = backlinks.find((b) => b.entityType === "page" && b.id === meeting.id);
      expect(pageHit).toBeDefined();
      expect(pageHit?.snippet).toContain("Ask for a second quote");

      const notesHit = backlinks.find((b) => b.entityType === "item" && b.id === tiles.id);
      expect(notesHit).toBeDefined();
      expect(notesHit?.snippet).toBe("Red ones. First Ask for a second quote, then these.");

      const commentHit = backlinks.find((b) => b.entityType === "item" && b.id === gutter.id);
      expect(commentHit).toBeDefined();
      expect(commentHit?.snippet).toBe("Do this after Ask for a second quote.");

      // Excerpts in search also resolve legacy task: mentions to live item titles instead of "…"
      const searchHits = core.search("Red ones");
      const tilesSearch = searchHits.find((r) => r.id === tiles.id);
      expect(tilesSearch?.snippet).toBe("Red ones. First Ask for a second quote, then these.");
    } finally {
      core.close();
    }
  });

  it("shows mention titles in excerpt helpers instead of ellipsis", () => {
    const id = "2a1ced57-1111-4000-8000-000000000001";
    const resolve = (prefix: string) => (id.startsWith(prefix) ? "Ask for a second quote" : null);

    expect(
      excerptAroundLink("Look at `task:2a1ced57` and [[Meeting two]]", "Meeting two", resolve),
    ).toBe("Look at Ask for a second quote and Meeting two");
    expect(
      excerptAroundLink(
        `Look at [Ask for a second quote](b4work://item/${id}) and [[Meeting two]]`,
        "Meeting two",
      ),
    ).toBe("Look at Ask for a second quote and Meeting two");
    expect(
      excerptAroundWords("First `task:2a1ced57`, then tiles", searchWords("First"), resolve),
    ).toBe("First Ask for a second quote, then tiles");
    expect(excerptAroundItemMention("First `task:2a1ced57`, then tiles", id, resolve)).toBe(
      "First Ask for a second quote, then tiles",
    );
  });
});
