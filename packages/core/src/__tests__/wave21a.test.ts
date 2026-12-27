import {
  findActiveSlashTrigger,
  MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES,
  MAX_USER_PAGE_TEMPLATES,
} from "@b4work/contracts";
import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport } from "../backup.ts";
import { commitWorkspaceImport, previewWorkspaceImport } from "../importer.ts";

describe("Wave 21A (v1.4.0) Pages Craft v2 & v1.3.0 Review Regressions", () => {
  it("findActiveSlashTrigger matches start-of-line and post-whitespace, ignoring URLs, paths, dates, and code", () => {
    expect(findActiveSlashTrigger("/")).toEqual({ query: "", startOffset: 0 });
    expect(findActiveSlashTrigger("/note")).toEqual({ query: "note", startOffset: 0 });
    expect(findActiveSlashTrigger("Hello /tab")).toEqual({ query: "tab", startOffset: 6 });
    expect(findActiveSlashTrigger("> /warn")).toEqual({ query: "warn", startOffset: 2 });
    expect(findActiveSlashTrigger("https://example.com/path")).toBeNull();
    expect(findActiveSlashTrigger("apps/web")).toBeNull();
    expect(findActiveSlashTrigger("12/25/2026")).toBeNull();
    expect(findActiveSlashTrigger("`inline /code")).toBeNull();
    expect(findActiveSlashTrigger("```\n/table")).toBeNull();
    expect(findActiveSlashTrigger("/a/b")).toBeNull();
  });

  it("User-authored page templates enforce human-only writes, caps, 50KB guard, Undo/Redo, and JSON v2 round-trip", () => {
    const core = new B4WorkCore(":memory:");
    try {
      // Agent actor cannot create templates
      expect(() =>
        core.createUserPageTemplate(
          { name: "Agent Sneak", contentMd: "# Hi" },
          { actor: { type: "agent", id: "bot-1" } },
        ),
      ).toThrow(/Only a human user/i);

      // Oversized >50KB content rejected
      expect(() =>
        core.createUserPageTemplate({
          name: "Too Big",
          contentMd: "x".repeat(MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES + 10),
        }),
      ).toThrow(/at most 50000 bytes/i);

      // Create, update, delete + Undo/Redo
      const created = core.createUserPageTemplate({
        name: "Incident Postmortem",
        description: "Blameless review",
        icon: "bug",
        contentMd: "## Summary\n\n> [!IMPORTANT]\n> Root cause here\n",
      });
      expect(core.listUserPageTemplates()).toHaveLength(1);

      const updated = core.updateUserPageTemplate(created.id, {
        name: "Incident Review",
        description: "Updated desc",
      });
      expect(updated.name).toBe("Incident Review");

      // Duplicate name case-insensitively rejected
      expect(() =>
        core.createUserPageTemplate({ name: "incident review", contentMd: "dup" }),
      ).toThrow(/already exists/i);

      // Undo update -> reverts name
      const eventsAfterUpdate = core.listEvents({ limit: 5 });
      const updEv = eventsAfterUpdate.find((e) => e.action === "page_template.updated");
      expect(updEv).toBeTruthy();
      core.undoEvent(updEv?.id ?? "");
      expect(core.getUserPageTemplate(created.id)?.name).toBe("Incident Postmortem");

      // Delete + Undo restores template
      core.deleteUserPageTemplate(created.id);
      expect(core.listUserPageTemplates()).toHaveLength(0);
      const delEv = core.listEvents({ limit: 5 }).find((e) => e.action === "page_template.deleted");
      core.undoEvent(delEv?.id ?? "");
      expect(core.listUserPageTemplates()).toHaveLength(1);

      // Export JSON v2 -> import into fresh DB restores pageTemplates atomically with Undo!
      const exported = buildWorkspaceJsonExport(core);
      expect(exported.pageTemplates).toHaveLength(1);

      const target = new B4WorkCore(":memory:");
      try {
        const preview = previewWorkspaceImport(target, {
          format: "b4work_json",
          content: JSON.stringify(exported),
        });
        expect(preview.counts.pageTemplates).toBe(1);

        const committed = commitWorkspaceImport(target, {
          format: "b4work_json",
          content: JSON.stringify(exported),
        });
        expect(committed.created.pageTemplates).toBe(1);
        expect(target.listUserPageTemplates()[0]?.name).toBe("Incident Postmortem");

        // Atomic Undo Batch removes imported template cleanly
        target.undoBatch(committed.batchId);
        expect(target.listUserPageTemplates()).toHaveLength(0);

        // Enforce 20-template cap
        for (let i = 0; i < MAX_USER_PAGE_TEMPLATES; i += 1) {
          target.createUserPageTemplate({ name: `Tpl ${i}`, contentMd: `Body ${i}` });
        }
        expect(() => target.createUserPageTemplate({ name: "Overflow", contentMd: "x" })).toThrow(
          /Maximum of 20/i,
        );
      } finally {
        target.close();
      }
    } finally {
      core.close();
    }
  });

  it("getPagesGraph enforces disabled/per_space gating, computes exact BFS 1-hop/2-hop & pre-truncation orphans, and caps at 150 nodes", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const spA = core.createSpace({ name: "Alpha", template: "project" });
      const spB = core.createSpace({ name: "Beta", template: "project" });

      const globalPage = core.createPage({
        spaceId: null,
        title: "Global Hub",
        contentMd: "Links to [[Alpha Root]]",
      });
      const p1 = core.createPage({
        spaceId: spA.space.id,
        title: "Alpha Root",
        contentMd: "Links to [[Alpha Child]]",
      });
      const p2 = core.createPage({
        spaceId: spA.space.id,
        title: "Alpha Child",
        contentMd: "Links to [[Alpha Leaf]]",
      });
      const p3 = core.createPage({
        spaceId: spA.space.id,
        title: "Alpha Leaf",
        contentMd: "End of chain",
      });
      const orphan = core.createPage({
        spaceId: spA.space.id,
        title: "Lonely Doc",
        contentMd: "No links",
      });
      const betaPage = core.createPage({
        spaceId: spB.space.id,
        title: "Beta Secret",
        contentMd: "See [[Alpha Root]]",
      });

      // Full graph sees all 6 nodes & 4 edges
      const full = core.getPagesGraph();
      expect(full.nodes).toHaveLength(6);
      expect(full.edges).toHaveLength(4);
      expect(full.nodes.find((n) => n.id === orphan.id)?.isOrphan).toBe(true);
      expect(full.nodes.find((n) => n.id === p1.id)?.degree).toBe(3);

      // Local 1-hop around Alpha Root -> Alpha Root, Global Hub, Alpha Child, Beta Secret (NOT Alpha Leaf or Lonely Doc)
      const hop1 = core.getPagesGraph({ focusPageId: p1.id, depth: 1 });
      const hop1Ids = new Set(hop1.nodes.map((n) => n.id));
      expect(hop1Ids.has(p1.id)).toBe(true);
      expect(hop1Ids.has(p2.id)).toBe(true);
      expect(hop1Ids.has(p3.id)).toBe(false);
      expect(hop1Ids.has(orphan.id)).toBe(false);

      // Local 2-hop around Alpha Root -> now reaches Alpha Leaf!
      const hop2 = core.getPagesGraph({ focusPageId: p1.id, depth: 2 });
      expect(hop2.nodes.some((n) => n.id === p3.id)).toBe(true);

      // per_space gating: enable pages ONLY for Alpha -> hides Global Hub AND Beta Secret!
      core.setModuleConfig("pages", { globalMode: "per_space", spaceId: null });
      core.setModuleConfig("pages", { enabled: true, spaceId: spA.space.id });
      core.setModuleConfig("pages", { enabled: false, spaceId: spB.space.id });

      const perSpaceGraph = core.getPagesGraph();
      const psIds = new Set(perSpaceGraph.nodes.map((n) => n.id));
      expect(psIds.has(globalPage.id)).toBe(false);
      expect(psIds.has(betaPage.id)).toBe(false);
      expect(psIds.has(p1.id)).toBe(true);
      // Direct probe for global or Beta space fails closed with MODULE_DISABLED
      expect(() => core.getPagesGraph({ spaceId: null })).toThrow(/chosen Spaces/i);
      expect(() => core.getPagesGraph({ spaceId: spB.space.id })).toThrow(/Pages is off/i);

      // Disabled globally -> throws MODULE_DISABLED
      core.setModuleConfig("pages", { globalMode: "disabled", spaceId: null });
      expect(() => core.getPagesGraph()).toThrow(/Pages is off/i);

      // 150-node cap check
      core.setModuleConfig("pages", { globalMode: "enabled", spaceId: null });
      for (let i = 0; i < 155; i += 1) {
        core.createPage({ spaceId: spA.space.id, title: `Node ${i}`, contentMd: "body" });
      }
      const capped = core.getPagesGraph({ spaceId: spA.space.id });
      expect(capped.nodes).toHaveLength(150);
      expect(capped.truncated).toBe(true);
      expect(capped.totalNodes).toBeGreaterThanOrEqual(159);
    } finally {
      core.close();
    }
  });
});
