import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readItemStartTime } from "@b4work/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { exportVaultMirror, importVaultMirror, parseMirrorMarkdown } from "../mirror.ts";

describe("Vault Mirror YAML multi-line scalars, numeric/boolean titles, and start_time round-trips", () => {
  const tempDirs: string[] = [];

  const makeTempDir = (prefix = "b4work-mirror-yaml-") => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses folded (>), literal (|), chomped (-/+), plain continuation, and multi-line quoted scalars on managed keys", () => {
    const foldedStrip = parseMirrorMarkdown(
      [
        "---",
        'b4work_id: "item-1"',
        'b4work_type: "item"',
        "b4work_version: 1",
        "title: >-",
        "  Coordinate the quarterly architecture review",
        "  across backend, desktop, and web teams",
        "waiting_note: >",
        "  Waiting on Alice to confirm",
        "  the revised launch window",
        "",
        "  Follow up Friday",
        "custom_extra: >-",
        "  Keep this extra",
        "  Obsidian property",
        "---",
        "",
        "Body text",
      ].join("\n"),
    );
    expect(foldedStrip?.meta.title).toBe(
      "Coordinate the quarterly architecture review across backend, desktop, and web teams",
    );
    expect(foldedStrip?.meta.waiting_note).toBe(
      "Waiting on Alice to confirm the revised launch window\nFollow up Friday\n",
    );
    expect(foldedStrip?.extraFmLines).toEqual([
      "custom_extra: >-",
      "  Keep this extra",
      "  Obsidian property",
    ]);

    const literalBlock = parseMirrorMarkdown(
      [
        "---",
        'b4work_id: "item-2"',
        "title: |-",
        "  Line one",
        "  # Not a comment",
        "  - Bullet",
        "waiting_note: |+",
        "  First line",
        "  Second line",
        "",
        "priority: high",
        "---",
        "",
        "Notes",
      ].join("\n"),
    );
    expect(literalBlock?.meta.title).toBe("Line one\n# Not a comment\n- Bullet");
    expect(literalBlock?.meta.waiting_note).toBe("First line\nSecond line\n\n");
    expect(literalBlock?.meta.priority).toBe("high");
    expect(literalBlock?.extraFmLines).toEqual([]);

    const indentIndicator = parseMirrorMarkdown(
      ["---", "title: |2-", "    Two leading spaces", "  Flush line", "---", "", "Body"].join("\n"),
    );
    expect(indentIndicator?.meta.title).toBe("  Two leading spaces\nFlush line");

    const plainContinuation = parseMirrorMarkdown(
      [
        "---",
        "title: Draft the long migration checklist that Obsidian wrapped past eighty",
        "  characters with status: ready and PR #42",
        "waiting_note:",
        "  Waiting for vendor quote",
        "  before signing off",
        "---",
        "",
        "Body",
      ].join("\n"),
    );
    expect(plainContinuation?.meta.title).toBe(
      "Draft the long migration checklist that Obsidian wrapped past eighty characters with status: ready and PR #42",
    );
    expect(plainContinuation?.meta.waiting_note).toBe(
      "Waiting for vendor quote before signing off",
    );

    const quotedMultiline = parseMirrorMarkdown(
      [
        "---",
        'title: "Release checklist: verify \\"migrations\\", run smoke tests, and',
        '  notify stakeholders about the timeline"',
        "waiting_note: 'Don''t forget: waiting on Bob''s",
        "  final review",
        "",
        "  Check again Tuesday'",
        'space: "Work \\',
        '  Space"',
        "---",
        "",
        "Body",
      ].join("\n"),
    );
    expect(quotedMultiline?.meta.title).toBe(
      'Release checklist: verify "migrations", run smoke tests, and notify stakeholders about the timeline',
    );
    expect(quotedMultiline?.meta.waiting_note).toBe(
      "Don't forget: waiting on Bob's final review\nCheck again Tuesday",
    );
    expect(quotedMultiline?.meta.space).toBe("Work Space");

    const wrappedLinks = parseMirrorMarkdown(
      [
        "---",
        "b4work_links:",
        '  - "[doc] Architecture specification wrapped across',
        '    two lines | https://docs.example.com/spec"',
        "---",
        "",
        "Body",
      ].join("\n"),
    );
    expect(wrappedLinks?.meta.b4work_links).toEqual([
      "[doc] Architecture specification wrapped across two lines | https://docs.example.com/spec",
    ]);
  });

  it("preserves Obsidian-wrapped multi-line titles & waiting notes and accepts numeric/boolean titles on import", () => {
    const core = new B4WorkCore(":memory:");
    const vaultDir = makeTempDir();
    try {
      const { space } = core.createSpace({ name: "Engineering", template: "project" });
      const item = core.createItem({
        spaceId: space.id,
        title: "Short title",
        waitingOn: "other",
        waitingNote: "Initial note",
      });
      const page = core.createPage({
        spaceId: space.id,
        title: "Annual Plan",
        contentMd: "Overview",
      });

      exportVaultMirror(core, vaultDir);

      const itemPath = join(
        vaultDir,
        "Spaces",
        "engineering",
        "Items",
        `short-title-${item.id.slice(0, 8)}.md`,
      );
      const pagePath = join(
        vaultDir,
        "Spaces",
        "engineering",
        "Pages",
        `annual-plan-${page.id.slice(0, 8)}.md`,
      );

      // Rewrite item frontmatter the way Obsidian's js-yaml wraps >80-char scalars
      const itemRaw = readFileSync(itemPath, "utf8");
      const wrappedItem = itemRaw
        .replace(
          'title: "Short title"',
          [
            "title: >-",
            "  Investigate intermittent timeout when syncing large vaults over slow",
            "  cloud storage mounts",
          ].join("\n"),
        )
        .replace(
          'waiting_note: "Initial note"',
          [
            "waiting_note:",
            "  Waiting for the QA team to reproduce",
            "  the timeout on macOS",
          ].join("\n"),
        );
      writeFileSync(itemPath, wrappedItem, "utf8");

      // Rewrite page title to an unquoted numeric YAML scalar (`title: 2026`)
      const pageRaw = readFileSync(pagePath, "utf8");
      writeFileSync(pagePath, pageRaw.replace('title: "Annual Plan"', "title: 2026"), "utf8");

      // Add a brand-new untracked page with an unquoted boolean YAML title (`title: true`)
      mkdirSync(join(vaultDir, "Pages"), { recursive: true });
      writeFileSync(
        join(vaultDir, "Pages", "boolean-note.md"),
        ["---", "title: true", "---", "", "Boolean title body"].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(vaultDir, "Pages", "zero-note.md"),
        ["---", "title: 0", "---", "", "Zero title body"].join("\n"),
        "utf8",
      );

      const imp = importVaultMirror(core, vaultDir, { importNewPages: true });
      expect(imp.conflicts).toEqual([]);
      expect(imp.itemsUpdated).toBe(1);
      expect(imp.pagesUpdated).toBe(1);
      expect(imp.pagesCreated).toBe(2);

      const updatedItem = core.getItem(item.id);
      expect(updatedItem?.title).toBe(
        "Investigate intermittent timeout when syncing large vaults over slow cloud storage mounts",
      );
      expect(updatedItem?.waitingNote).toBe(
        "Waiting for the QA team to reproduce the timeout on macOS",
      );
      expect(core.getPage(page.id)?.title).toBe("2026");

      const newBoolPage = core.listPages().find((p) => p.contentMd === "Boolean title body");
      expect(newBoolPage?.title).toBe("true");
      const newZeroPage = core.listPages().find((p) => p.contentMd === "Zero title body");
      expect(newZeroPage?.title).toBe("0");
    } finally {
      core.close();
    }
  });

  it("round-trips, edits, clears, and deletes start_time cleanly without duplicating frontmatter lines or breaking legacy fmVersion vaults", () => {
    const core = new B4WorkCore(":memory:");
    const vaultDir = makeTempDir();
    try {
      const { space } = core.createSpace({ name: "Schedule", template: "life_area" });
      const item = core.createItem({
        spaceId: space.id,
        title: "Dentist checkup",
        scheduledFor: "2026-12-28",
        startTime: "09:05",
      });

      const exp1 = exportVaultMirror(core, vaultDir);
      expect(exp1.itemsWritten).toBe(1);

      const itemRel = join(
        "Spaces",
        "schedule",
        "Items",
        `dentist-checkup-${item.id.slice(0, 8)}.md`,
      );
      const itemPath = join(vaultDir, itemRel);
      const manifestPath = join(vaultDir, ".b4work-mirror.json");

      const countStartTimeLines = (raw: string) =>
        raw.split("\n").filter((line) => line.startsWith("start_time:")).length;

      // 1. Initial export stamps fmVersion: 6 and emits exactly one start_time line (not in extraFmLines!)
      const raw1 = readFileSync(itemPath, "utf8");
      expect(countStartTimeLines(raw1)).toBe(1);
      expect(raw1).toContain('start_time: "09:05"');
      expect(parseMirrorMarkdown(raw1)?.extraFmLines).toEqual([]);
      const manifest1 = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        files: Record<string, { fmVersion?: number }>;
      };
      expect(manifest1.files[itemRel]?.fmVersion).toBe(6);

      // 2. Edit start_time in vault -> import -> file still has ONLY ONE start_time line
      writeFileSync(itemPath, raw1.replace('start_time: "09:05"', 'start_time: "08:30"'), "utf8");
      const imp1 = importVaultMirror(core, vaultDir);
      expect(imp1.itemsUpdated).toBe(1);
      expect(imp1.conflicts).toEqual([]);
      expect(readItemStartTime(core.getItem(item.id)?.meta)).toBe("08:30");
      const rawAfterImp1 = readFileSync(itemPath, "utf8");
      expect(countStartTimeLines(rawAfterImp1)).toBe(1);
      expect(rawAfterImp1).toContain('start_time: "08:30"');
      expect(parseMirrorMarkdown(rawAfterImp1)?.extraFmLines).toEqual([]);

      // 3. Edit startTime in B4Work DB -> export -> import: must NOT duplicate or revert to 08:30!
      core.updateItem(item.id, { startTime: "10:15" });
      exportVaultMirror(core, vaultDir);
      const rawAfterDbEdit = readFileSync(itemPath, "utf8");
      expect(countStartTimeLines(rawAfterDbEdit)).toBe(1);
      expect(rawAfterDbEdit).toContain('start_time: "10:15"');
      expect(rawAfterDbEdit).not.toContain("08:30");
      expect(importVaultMirror(core, vaultDir)).toMatchObject({
        itemsUpdated: 0,
        unchanged: 1,
        conflicts: [],
      });
      expect(readItemStartTime(core.getItem(item.id)?.meta)).toBe("10:15");

      // 4. Clear startTime in B4Work DB -> export -> import: must NOT resurrect old start_time!
      core.updateItem(item.id, { startTime: null });
      exportVaultMirror(core, vaultDir);
      const rawAfterDbClear = readFileSync(itemPath, "utf8");
      expect(countStartTimeLines(rawAfterDbClear)).toBe(0);
      expect(importVaultMirror(core, vaultDir)).toMatchObject({
        itemsUpdated: 0,
        unchanged: 1,
        conflicts: [],
      });
      expect(readItemStartTime(core.getItem(item.id)?.meta)).toBeNull();

      // 5. Clear start_time via YAML `null`, `~`, and empty value (`start_time:`)
      for (const clearSyntax of ["start_time: null", "start_time: ~", "start_time:"]) {
        core.updateItem(item.id, { startTime: "14:00" });
        exportVaultMirror(core, vaultDir);
        const curRaw = readFileSync(itemPath, "utf8");
        expect(curRaw).toContain('start_time: "14:00"');
        writeFileSync(itemPath, curRaw.replace('start_time: "14:00"', clearSyntax), "utf8");
        const impClear = importVaultMirror(core, vaultDir);
        expect(impClear.itemsUpdated).toBe(1);
        expect(impClear.conflicts).toEqual([]);
        expect(readItemStartTime(core.getItem(item.id)?.meta)).toBeNull();
        expect(countStartTimeLines(readFileSync(itemPath, "utf8"))).toBe(0);
      }

      // 6. Legacy fmVersion: 5 manifest safety: omitting start_time on an edited file does NOT wipe DB startTime
      core.updateItem(item.id, { startTime: "15:45" });
      exportVaultMirror(core, vaultDir);
      const legacyManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        version: 1;
        files: Record<string, { fmVersion?: number; sha256: string; dbVersion: number }>;
      };
      const entry = legacyManifest.files[itemRel];
      if (!entry) throw new Error("Expected manifest entry");
      entry.fmVersion = 5;
      writeFileSync(manifestPath, JSON.stringify(legacyManifest, null, 2), "utf8");

      const legacyFile = `${readFileSync(itemPath, "utf8")
        .split("\n")
        .filter((line) => !line.startsWith("start_time:"))
        .join("\n")}\nLegacy note body\n`;
      writeFileSync(itemPath, legacyFile, "utf8");
      const impLegacy = importVaultMirror(core, vaultDir);
      expect(impLegacy.itemsUpdated).toBe(1);
      expect(readItemStartTime(core.getItem(item.id)?.meta)).toBe("15:45");

      // 7. Now stamped fmVersion: 6 -> deleting the start_time line completely clears DB startTime!
      const deletedStartTimeFile = readFileSync(itemPath, "utf8")
        .split("\n")
        .filter((line) => !line.startsWith("start_time:"))
        .join("\n");
      writeFileSync(itemPath, deletedStartTimeFile, "utf8");
      const impDelete = importVaultMirror(core, vaultDir);
      expect(impDelete.itemsUpdated).toBe(1);
      expect(impDelete.conflicts).toEqual([]);
      expect(readItemStartTime(core.getItem(item.id)?.meta)).toBeNull();
      expect(countStartTimeLines(readFileSync(itemPath, "utf8"))).toBe(0);

      // 8. Self-healing: legacy duplicate start_time lines on disk collapse cleanly to a single line
      core.updateItem(item.id, { startTime: "16:00" });
      exportVaultMirror(core, vaultDir);
      const dupRaw = readFileSync(itemPath, "utf8").replace(
        "updated_at:",
        'start_time: "07:00"\nupdated_at:',
      );
      expect(countStartTimeLines(dupRaw)).toBe(2);
      expect(parseMirrorMarkdown(dupRaw)?.extraFmLines).toEqual([]);
      writeFileSync(itemPath, dupRaw, "utf8");
      const impHealed = importVaultMirror(core, vaultDir);
      expect(impHealed.itemsUpdated).toBe(1);
      expect(readItemStartTime(core.getItem(item.id)?.meta)).toBe("07:00");
      expect(countStartTimeLines(readFileSync(itemPath, "utf8"))).toBe(1);
    } finally {
      core.close();
    }
  });
});
