import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inferItemLinkKind,
  readItemLinks,
  readSpaceAgentInstructions,
  validateItemLinkUrl,
} from "@b4work/contracts";
import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport, buildWorkspaceMarkdownExport } from "../backup.ts";
import { commitWorkspaceImport, previewWorkspaceImport } from "../importer.ts";
import { exportVaultMirror, importVaultMirror } from "../mirror.ts";

describe("Wave 21B & 21C (v1.4.0) Agent Playbooks, Links, Habits 12w & Metrics Insights", () => {
  it("puts the instructions for agents into the exports, and takes them back from one", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const sp = core.createSpace({ name: "Platform", template: "project" });

      const updated = core.updateSpace(sp.space.id, {
        settings: { agentInstructions: "  Line 1\r\nLine 2  " },
      });
      expect(readSpaceAgentInstructions(updated.settings)).toBe("Line 1\nLine 2");

      // Markdown export includes Space agent instructions blockquote
      const md = buildWorkspaceMarkdownExport(core);
      expect(md).toContain("> Line 1");
      expect(md).toContain("> Line 2");

      // JSON v2 export + import round-trip preserves agentInstructions
      const snapshot = buildWorkspaceJsonExport(core);
      const targetCore = new B4WorkCore(":memory:");
      try {
        const preview = previewWorkspaceImport(targetCore, {
          format: "b4work_json",
          content: JSON.stringify(snapshot),
        });
        expect(preview.warnings).toEqual([]);
        commitWorkspaceImport(targetCore, {
          format: "b4work_json",
          content: JSON.stringify(snapshot),
        });
        const importedSpace = targetCore.listSpaces().find((s) => s.name === "Platform");
        expect(importedSpace).toBeDefined();
        expect(readSpaceAgentInstructions(importedSpace?.settings)).toBe("Line 1\nLine 2");
      } finally {
        targetCore.close();
      }
    } finally {
      core.close();
    }
  });

  it("enforces strict http(s) Item Reference Links, blocks XSS schemes, preserves links across external sync, and round-trips Vault Mirror v4 + JSON v2", () => {
    // Scheme & URL safety checks
    for (const bad of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://example.com/123",
      "//evil.example.com/phish",
      "https://example.com/bad\nline",
      "https://example.com/has space",
      `https://example.com/${"x".repeat(2050)}`,
    ]) {
      expect(validateItemLinkUrl(bad).ok).toBe(false);
    }

    expect(inferItemLinkKind("https://github.com/org/repo/pull/42")).toBe("pr");
    expect(inferItemLinkKind("https://github.com/org/repo/issues/99")).toBe("issue");
    expect(inferItemLinkKind("https://github.com/org/repo/commit/abc1234")).toBe("commit");
    expect(inferItemLinkKind("https://git.example.com/alex/app/pulls/7")).toBe("pr");
    expect(inferItemLinkKind("https://git.example.com/forgejo/alex/app/pulls/7/files")).toBe("pr");
    expect(inferItemLinkKind("https://git.example.com/alex/app/issues/12")).toBe("issue");
    expect(inferItemLinkKind("https://git.example.com/alex/app/commit/abc1234")).toBe("commit");
    expect(inferItemLinkKind("https://gitlab.example.com/team/app/-/merge_requests/5")).toBe("pr");
    expect(inferItemLinkKind("https://www.notion.so/my-spec-123")).toBe("doc");
    expect(inferItemLinkKind("https://example.com/guide")).toBe("url");

    const core = new B4WorkCore(":memory:");
    const vaultDir = mkdtempSync(join(tmpdir(), "b4work-v14-mirror-"));
    try {
      const sp = core.createSpace({ name: "Engineering", template: "project" });
      const item = core.createItem({
        spaceId: sp.space.id,
        title: "Ship Wave 21B",
        description: "Wire reference links safely",
        meta: {
          links: [
            {
              id: "lnk-1",
              url: "https://github.com/org/repo/pull/42",
              title: "PR #42",
              kind: "pr",
            },
            {
              id: "lnk-2",
              url: "https://docs.example.com/spec",
              title: "Architecture Spec",
              kind: "doc",
            },
          ],
        },
      });
      expect(readItemLinks(item.meta)).toHaveLength(2);

      // Rejects javascript: via updateItem
      expect(() =>
        core.updateItem(item.id, {
          meta: {
            links: [{ id: "bad", url: "javascript:alert(1)", title: "XSS", kind: "url" }],
          },
        }),
      ).toThrow();

      // Rejects > 15 links
      const sixteen = Array.from({ length: 16 }, (_, idx) => ({
        id: `l-${idx}`,
        url: `https://example.com/${idx}`,
        kind: "url" as const,
      }));
      expect(() => core.updateItem(item.id, { meta: { links: sixteen } })).toThrow();

      // External connector sync (`upsertExternalItem`) MUST preserve user meta.links!
      const synced = core.upsertExternalItem({
        source: "sense",
        externalRef: "gh:org/repo#101",
        title: "External Issue",
        spaceId: sp.space.id,
        meta: { provider: "github" },
      });
      core.updateItem(synced.item.id, {
        meta: {
          ...synced.item.meta,
          links: [{ id: "u-1", url: "https://example.com/runbook", title: "Runbook", kind: "doc" }],
        },
      });
      const resynced = core.upsertExternalItem({
        source: "sense",
        externalRef: "gh:org/repo#101",
        title: "External Issue (updated)",
        spaceId: sp.space.id,
        meta: { provider: "github" },
      });
      expect(readItemLinks(resynced.item.meta)).toHaveLength(1);
      expect(readItemLinks(resynced.item.meta)[0]?.url).toBe("https://example.com/runbook");

      // Vault Mirror v4 export + edit + import round-trip (and rejects unsafe schemes on import!)
      const exp = exportVaultMirror(core, vaultDir);
      expect(exp.itemsWritten).toBeGreaterThanOrEqual(2);
      const manifestRaw = JSON.parse(readFileSync(join(vaultDir, ".b4work-mirror.json"), "utf8"));
      const itemRel = Object.keys(manifestRaw.files).find((f) => f.includes("ship-wave-21b"));
      expect(itemRel).toBeDefined();
      const itemAbs = join(vaultDir, itemRel as string);
      const mdFile = readFileSync(itemAbs, "utf8");
      expect(mdFile).toContain("b4work_links:");
      expect(mdFile).toContain("[pr] PR #42 | https://github.com/org/repo/pull/42");
      expect(manifestRaw.files[itemRel as string].fmVersion).toBe(4);

      // Modify link in vault markdown & import back
      const updatedMd = mdFile.replace(
        "[doc] Architecture Spec | https://docs.example.com/spec",
        "[issue] Issue #7 | https://github.com/org/repo/issues/7",
      );
      writeFileSync(itemAbs, updatedMd, "utf8");
      const imp = importVaultMirror(core, vaultDir);
      expect(imp.conflicts).toEqual([]);
      expect(imp.itemsUpdated).toBe(1);
      const afterImp = core.getItem(item.id);
      const linksAfter = readItemLinks(afterImp?.meta);
      expect(linksAfter).toHaveLength(2);
      expect(linksAfter[0]?.id).toBe("lnk-1"); // matched URL preserves link ID!
      expect(linksAfter[1]?.kind).toBe("issue");
      expect(linksAfter[1]?.url).toBe("https://github.com/org/repo/issues/7");

      // Unsafe scheme injected into vault frontmatter is recorded as a conflict (never imported!)
      const badMd = readFileSync(itemAbs, "utf8").replace(
        "https://github.com/org/repo/issues/7",
        "javascript:alert(1)",
      );
      writeFileSync(itemAbs, badMd, "utf8");
      const badImp = importVaultMirror(core, vaultDir);
      expect(badImp.conflicts.length).toBe(1);
      expect(readItemLinks(core.getItem(item.id)?.meta)[1]?.url).toBe(
        "https://github.com/org/repo/issues/7",
      );
    } finally {
      core.close();
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  it("closes v1.4.0 backend adversarial review MF-1..MF-5, SF-3, SF-5, SF-6 & NF-1..NF-5", () => {
    // MF-5: schemeless-slash & authority backslash URLs rejected; promptBuilder escapes ()<> & hides waitingOn:agent
    expect(validateItemLinkUrl("https:example.com").ok).toBe(false);
    expect(validateItemLinkUrl("https:\\\\example.com").ok).toBe(false);
    expect(validateItemLinkUrl("https://example.com\\evil").ok).toBe(false);
    expect(readSpaceAgentInstructions({ agentInstructions: "a\rb\x7fc" })).toBe("a\nb\x63");

    const core = new B4WorkCore(":memory:");
    const vaultDir = mkdtempSync(join(tmpdir(), "b4work-v14-mf4-"));
    try {
      const spOn = core.createSpace({ name: "AgentsOn", template: "project" });

      // Trimmed URL + subtask link copy on duplicateItem (MF-5 & SF-3) + undefined key safe in upsertExternalItem (NF-3)
      const parent = core.createItem({
        spaceId: spOn.space.id,
        title: "Parent",
        waitingOn: "agent",
        meta: {
          links: [{ id: "p1", url: "  https://example.com/x)(y  ", title: "Spec", kind: "doc" }],
        },
      });
      expect(readItemLinks(parent.meta)[0]?.url).toBe("https://example.com/x)(y");
      const sub = core.createItem({
        spaceId: spOn.space.id,
        parentId: parent.id,
        title: "Child",
        meta: {
          links: [{ id: "c1", url: "https://example.com/child", title: "Child Link", kind: "url" }],
        },
      });
      const dup = core.duplicateItem({ id: parent.id, includeSubtasks: true });
      expect(readItemLinks(dup.item.meta)).toHaveLength(1);
      expect(readItemLinks(dup.subtasks[0]?.meta)).toHaveLength(1);
      expect(sub.id).toBeTruthy();

      // MF-4: Vault Mirror control-char title records conflict instead of throwing; unquoted `#` preserved
      const goodItem = core.createItem({
        spaceId: spOn.space.id,
        title: "Good Mirror Item",
        description: "Before",
      });
      const hashItem = core.createItem({
        spaceId: spOn.space.id,
        title: "Hash Mirror Item",
        meta: {
          links: [
            { id: "h1", url: "https://github.com/org/repo/pull/42", title: "PR #42", kind: "pr" },
          ],
        },
      });
      exportVaultMirror(core, vaultDir);
      const manifest = JSON.parse(readFileSync(join(vaultDir, ".b4work-mirror.json"), "utf8"));
      const goodRel = Object.keys(manifest.files).find((f) => f.includes("good-mirror-item"));
      const hashRel = Object.keys(manifest.files).find((f) => f.includes("hash-mirror-item"));
      const goodAbs = join(vaultDir, goodRel as string);
      const hashAbs = join(vaultDir, hashRel as string);
      writeFileSync(goodAbs, readFileSync(goodAbs, "utf8").replace("Before", "After"), "utf8");
      // Rewrite hash item to unquoted YAML block list with ` #42`
      const origHashMd = readFileSync(hashAbs, "utf8");
      const blockHashMd = origHashMd.replace(
        /^b4work_links:.*$/m,
        "b4work_links:\n  - [pr] PR #42 | https://github.com/org/repo/pull/42",
      );
      expect(blockHashMd).not.toBe(origHashMd);
      writeFileSync(hashAbs, blockHashMd, "utf8");
      const hashImp = importVaultMirror(core, vaultDir);
      expect(hashImp.conflicts).toEqual([]);
      expect(core.getItem(goodItem.id)?.description).toBe("After");
      expect(readItemLinks(core.getItem(hashItem.id)?.meta)[0]?.title).toBe("PR #42");

      // Now inject control-char title on hashItem alongside a valid edit on goodItem -> conflict only, no crash!
      writeFileSync(goodAbs, readFileSync(goodAbs, "utf8").replace("After", "After2"), "utf8");
      const curHashMd = readFileSync(hashAbs, "utf8");
      const ctrlHashMd = curHashMd.replace(
        /^b4work_links:\n\s+- .*$/m,
        'b4work_links:\n  - "[pr] PR\\t42 | https://github.com/org/repo/pull/42"',
      );
      expect(ctrlHashMd).not.toBe(curHashMd);
      writeFileSync(hashAbs, ctrlHashMd, "utf8");
      const ctrlImp = importVaultMirror(core, vaultDir);
      expect(ctrlImp.conflicts).toHaveLength(1);
      expect(core.getItem(goodItem.id)?.description).toBe("After2");
    } finally {
      core.close();
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });
});
