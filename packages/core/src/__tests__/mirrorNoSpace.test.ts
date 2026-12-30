import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { exportVaultMirror, importVaultMirror } from "../mirror.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "b4work-mirror-nospace-"));
  tempDirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Vault Mirror strict Space root and legacy Inbox/ / No Space/ compatibility", () => {
  it("exports all items and pages under Spaces/<slug>/ and routes untargeted items into Personal", () => {
    const core = new B4WorkCore(":memory:");
    const vaultDir = makeTempDir();
    try {
      const { space: personal } = core.createSpace({ name: "Personal", template: "life_area" });
      const inPersonal = core.createItem({
        spaceId: personal.id,
        title: "Buy milk",
        description: "Whole milk",
      });
      const untargetedItem = core.createItem({
        spaceId: null,
        type: "task",
        title: "Loose item",
        description: "Initial note",
      });
      const untargetedPage = core.createPage({
        spaceId: null,
        title: "Scratchpad",
        contentMd: "Global note",
      });

      expect(untargetedItem.spaceId).toBe(personal.id);
      expect(untargetedPage.spaceId).toBe(personal.id);

      exportVaultMirror(core, vaultDir);

      const personalItemPath = join(
        vaultDir,
        "Spaces",
        "personal",
        "Items",
        `buy-milk-${inPersonal.id.slice(0, 8)}.md`,
      );
      const looseItemPath = join(
        vaultDir,
        "Spaces",
        "personal",
        "Items",
        `loose-item-${untargetedItem.id.slice(0, 8)}.md`,
      );
      const scratchpadPath = join(
        vaultDir,
        "Spaces",
        "personal",
        "Pages",
        `scratchpad-${untargetedPage.id.slice(0, 8)}.md`,
      );

      expect(existsSync(personalItemPath)).toBe(true);
      expect(existsSync(looseItemPath)).toBe(true);
      expect(existsSync(scratchpadPath)).toBe(true);
      expect(existsSync(join(vaultDir, "Inbox"))).toBe(false);
      expect(existsSync(join(vaultDir, "No Space"))).toBe(false);

      expect(readFileSync(personalItemPath, "utf8")).toContain('space: "personal"');
      expect(readFileSync(looseItemPath, "utf8")).toContain('space: "personal"');
      expect(readFileSync(scratchpadPath, "utf8")).toContain('space: "personal"');

      // Round-trip edits in Spaces/personal/ import back into B4Work cleanly
      writeFileSync(
        looseItemPath,
        `${readFileSync(looseItemPath, "utf8")}\nUpdated in Personal.`,
        "utf8",
      );
      const imp = importVaultMirror(core, vaultDir);
      expect(imp.itemsUpdated).toBe(1);
      expect(imp.conflicts).toEqual([]);
      expect(core.getItem(untargetedItem.id)?.description).toContain("Updated in Personal.");
    } finally {
      core.close();
    }
  });

  it("imports edits from legacy Inbox/ (space: inbox) and Pages/ (space: global) seamlessly", () => {
    const core = new B4WorkCore(":memory:");
    const vaultDir = makeTempDir();
    try {
      const item = core.createItem({
        spaceId: null,
        type: "intake",
        title: "Legacy task",
        description: "Before edit",
      });
      const page = core.createPage({
        spaceId: null,
        title: "Legacy note",
        contentMd: "Old body",
      });

      const legacyItemRel = join("Inbox", `legacy-task-${item.id.slice(0, 8)}.md`);
      const legacyPageRel = join("Pages", `legacy-note-${page.id.slice(0, 8)}.md`);
      mkdirSync(join(vaultDir, "Inbox"), { recursive: true });
      mkdirSync(join(vaultDir, "Pages"), { recursive: true });

      const legacyItemContent = [
        "---",
        `b4work_id: ${JSON.stringify(item.id)}`,
        'b4work_type: "item"',
        `b4work_version: ${item.version}`,
        'type: "intake"',
        'space: "inbox"',
        'priority: "none"',
        "completed: false",
        `title: ${JSON.stringify(item.title)}`,
        `updated_at: ${JSON.stringify(item.updatedAt)}`,
        "---",
        "",
        "Before edit",
      ].join("\n");
      const legacyPageContent = [
        "---",
        `b4work_id: ${JSON.stringify(page.id)}`,
        'b4work_type: "page"',
        `b4work_version: ${page.version}`,
        'kind: "doc"',
        'space: "global"',
        `title: ${JSON.stringify(page.title)}`,
        `updated_at: ${JSON.stringify(page.updatedAt)}`,
        "---",
        "",
        "Old body",
      ].join("\n");

      writeFileSync(join(vaultDir, legacyItemRel), legacyItemContent, "utf8");
      writeFileSync(join(vaultDir, legacyPageRel), legacyPageContent, "utf8");
      writeFileSync(
        join(vaultDir, ".b4work-mirror.json"),
        JSON.stringify(
          {
            version: 1,
            files: {
              [legacyItemRel]: {
                id: item.id,
                entityType: "item",
                dbVersion: item.version,
                sha256: sha256(legacyItemContent),
                fmVersion: 4,
              },
              [legacyPageRel]: {
                id: page.id,
                entityType: "page",
                dbVersion: page.version,
                sha256: sha256(legacyPageContent),
                fmVersion: 4,
              },
            },
            attachments: {},
          },
          null,
          2,
        ),
        "utf8",
      );

      // Unmodified legacy files report unchanged
      expect(importVaultMirror(core, vaultDir)).toMatchObject({
        itemsUpdated: 0,
        pagesUpdated: 0,
        unchanged: 2,
        conflicts: [],
      });

      // Edited legacy files import cleanly and refresh frontmatter to their Space slug ("personal")
      writeFileSync(
        join(vaultDir, legacyItemRel),
        legacyItemContent.replace("Before edit", "Edited in legacy Inbox"),
        "utf8",
      );
      writeFileSync(
        join(vaultDir, legacyPageRel),
        legacyPageContent.replace("Old body", "Edited legacy global page"),
        "utf8",
      );

      const imp = importVaultMirror(core, vaultDir);
      expect(imp.itemsUpdated).toBe(1);
      expect(imp.pagesUpdated).toBe(1);
      expect(imp.conflicts).toEqual([]);
      expect(core.getItem(item.id)?.description).toBe("Edited in legacy Inbox");
      expect(core.getPage(page.id)?.contentMd).toBe("Edited legacy global page");
      expect(readFileSync(join(vaultDir, legacyItemRel), "utf8")).toContain('space: "personal"');
      expect(readFileSync(join(vaultDir, legacyPageRel), "utf8")).toContain('space: "personal"');
    } finally {
      core.close();
    }
  });

  it("migrates clean legacy Inbox/ files to No Space/ (keeping extra properties and removing empty Inbox/), while preserving dirty edits without duplicates", () => {
    const core = new B4WorkCore(":memory:");
    const vaultDir = makeTempDir();
    try {
      const cleanItem = core.createItem({
        spaceId: null,
        type: "task",
        title: "Clean legacy task",
        description: "Clean body",
      });
      const dirtyItem = core.createItem({
        spaceId: null,
        type: "task",
        title: "Dirty legacy task",
        description: "Original body",
      });

      const cleanLegacyRel = join("Inbox", `clean-legacy-task-${cleanItem.id.slice(0, 8)}.md`);
      const dirtyLegacyRel = join("Inbox", `dirty-legacy-task-${dirtyItem.id.slice(0, 8)}.md`);
      mkdirSync(join(vaultDir, "Inbox"), { recursive: true });

      const cleanContent = [
        "---",
        `b4work_id: ${JSON.stringify(cleanItem.id)}`,
        'b4work_type: "item"',
        `b4work_version: ${cleanItem.version}`,
        'type: "task"',
        'space: "inbox"',
        'priority: "none"',
        "completed: false",
        `title: ${JSON.stringify(cleanItem.title)}`,
        `updated_at: ${JSON.stringify(cleanItem.updatedAt)}`,
        "tags:",
        "- errand",
        "---",
        "",
        "Clean body",
      ].join("\n");
      const dirtyBaseline = [
        "---",
        `b4work_id: ${JSON.stringify(dirtyItem.id)}`,
        'b4work_type: "item"',
        `b4work_version: ${dirtyItem.version}`,
        'type: "task"',
        'space: "inbox"',
        'priority: "none"',
        "completed: false",
        `title: ${JSON.stringify(dirtyItem.title)}`,
        `updated_at: ${JSON.stringify(dirtyItem.updatedAt)}`,
        "---",
        "",
        "Original body",
      ].join("\n");

      writeFileSync(join(vaultDir, cleanLegacyRel), cleanContent, "utf8");
      writeFileSync(
        join(vaultDir, dirtyLegacyRel),
        `${dirtyBaseline}\nUnsaved Obsidian note`,
        "utf8",
      );
      writeFileSync(
        join(vaultDir, ".b4work-mirror.json"),
        JSON.stringify(
          {
            version: 1,
            files: {
              [cleanLegacyRel]: {
                id: cleanItem.id,
                entityType: "item",
                dbVersion: cleanItem.version,
                sha256: sha256(cleanContent),
                fmVersion: 4,
              },
              [dirtyLegacyRel]: {
                id: dirtyItem.id,
                entityType: "item",
                dbVersion: dirtyItem.version,
                sha256: sha256(dirtyBaseline),
                fmVersion: 4,
              },
            },
            attachments: {},
          },
          null,
          2,
        ),
        "utf8",
      );

      // Re-export migrates the clean item (with extra Obsidian tags) into Spaces/personal/Items and preserves the dirty item in Inbox/ without duplicating it
      const exp1 = exportVaultMirror(core, vaultDir);
      const cleanNewPath = join(
        vaultDir,
        "Spaces",
        "personal",
        "Items",
        `clean-legacy-task-${cleanItem.id.slice(0, 8)}.md`,
      );
      const dirtyNewPath = join(
        vaultDir,
        "Spaces",
        "personal",
        "Items",
        `dirty-legacy-task-${dirtyItem.id.slice(0, 8)}.md`,
      );

      expect(existsSync(cleanNewPath)).toBe(true);
      expect(existsSync(join(vaultDir, cleanLegacyRel))).toBe(false);
      expect(readFileSync(cleanNewPath, "utf8")).toContain('space: "personal"');
      expect(readFileSync(cleanNewPath, "utf8")).toContain("tags:\n- errand");

      expect(existsSync(join(vaultDir, dirtyLegacyRel))).toBe(true);
      expect(existsSync(dirtyNewPath)).toBe(false);
      expect(exp1.preservedDirtyFiles).toEqual([dirtyLegacyRel]);

      // Importing the dirty legacy file then re-exporting moves it cleanly and removes empty Inbox/
      const imp = importVaultMirror(core, vaultDir);
      expect(imp.itemsUpdated).toBe(1);
      expect(core.getItem(dirtyItem.id)?.description).toContain("Unsaved Obsidian note");

      const exp2 = exportVaultMirror(core, vaultDir);
      expect(exp2.preservedDirtyFiles).toEqual([]);
      expect(existsSync(dirtyNewPath)).toBe(true);
      expect(existsSync(join(vaultDir, dirtyLegacyRel))).toBe(false);
      expect(existsSync(join(vaultDir, "Inbox"))).toBe(false);
    } finally {
      core.close();
    }
  });

  it("supports targeted { overwriteDirty: true, onlyFiles: [legacyInboxRel] } both with and without a manifest, and ignores stray directories", () => {
    for (const withManifest of [true, false]) {
      const core = new B4WorkCore(":memory:");
      const vaultDir = makeTempDir();
      try {
        const dirtyItem = core.createItem({
          spaceId: null,
          type: "task",
          title: "Dirty legacy item",
          description: "DB body",
        });
        const otherItem = core.createItem({
          spaceId: null,
          type: "task",
          title: "Other item",
          description: "Other body",
        });

        const dirtyLegacyRel = join("Inbox", `dirty-legacy-item-${dirtyItem.id.slice(0, 8)}.md`);
        const strayDirRel = join("Inbox", `other-item-${otherItem.id.slice(0, 8)}.md`);
        mkdirSync(join(vaultDir, "Inbox"), { recursive: true });
        // A stray directory at the legacy fallback path must not throw VALIDATION
        mkdirSync(join(vaultDir, strayDirRel), { recursive: true });

        const dirtyBaseline = [
          "---",
          `b4work_id: ${JSON.stringify(dirtyItem.id)}`,
          'b4work_type: "item"',
          `b4work_version: ${dirtyItem.version}`,
          'type: "task"',
          'space: "inbox"',
          'priority: "none"',
          "completed: false",
          `title: ${JSON.stringify(dirtyItem.title)}`,
          `updated_at: ${JSON.stringify(dirtyItem.updatedAt)}`,
          "tags:",
          "- keep-me",
          "---",
          "",
          "DB body",
        ].join("\n");
        writeFileSync(
          join(vaultDir, dirtyLegacyRel),
          `${dirtyBaseline}\nConflicting disk edit`,
          "utf8",
        );

        if (withManifest) {
          writeFileSync(
            join(vaultDir, ".b4work-mirror.json"),
            JSON.stringify(
              {
                version: 1,
                files: {
                  [dirtyLegacyRel]: {
                    id: dirtyItem.id,
                    entityType: "item",
                    dbVersion: dirtyItem.version,
                    sha256: sha256(dirtyBaseline),
                    fmVersion: 4,
                  },
                },
                attachments: {},
              },
              null,
              2,
            ),
            "utf8",
          );
        }

        // Targeted overwrite of ONLY the legacy Inbox file migrates it to Spaces/personal/Items and keeps extra frontmatter
        const res = exportVaultMirror(core, vaultDir, {
          overwriteDirty: true,
          onlyFiles: [dirtyLegacyRel],
        });
        const migratedPath = join(
          vaultDir,
          "Spaces",
          "personal",
          "Items",
          `dirty-legacy-item-${dirtyItem.id.slice(0, 8)}.md`,
        );
        const untouchedOtherPath = join(
          vaultDir,
          "Spaces",
          "personal",
          "Items",
          `other-item-${otherItem.id.slice(0, 8)}.md`,
        );

        expect(res.itemsWritten).toBe(1);
        expect(res.preservedDirtyFiles).toEqual([]);
        expect(res.renamedFiles).toEqual([dirtyLegacyRel]);
        expect(res.removedStaleFiles).toEqual([]);
        expect(existsSync(migratedPath)).toBe(true);
        expect(existsSync(join(vaultDir, dirtyLegacyRel))).toBe(false);
        expect(existsSync(untouchedOtherPath)).toBe(false);
        expect(readFileSync(migratedPath, "utf8")).toContain('space: "personal"');
        expect(readFileSync(migratedPath, "utf8")).toContain("tags:\n- keep-me");
        expect(readFileSync(migratedPath, "utf8")).not.toContain("Conflicting disk edit");
        // Inbox/ still holds the stray directory, so it is NOT deleted while non-empty
        expect(existsSync(join(vaultDir, "Inbox"))).toBe(true);

        // Removing the stray directory and running a targeted overwrite on a fresh vault removes empty Inbox/ too
        rmSync(join(vaultDir, strayDirRel), { recursive: true, force: true });
        rmSync(migratedPath, { force: true });
        writeFileSync(join(vaultDir, dirtyLegacyRel), `${dirtyBaseline}\nSecond edit`, "utf8");
        if (!withManifest) {
          rmSync(join(vaultDir, ".b4work-mirror.json"), { force: true });
        } else {
          writeFileSync(
            join(vaultDir, ".b4work-mirror.json"),
            JSON.stringify(
              {
                version: 1,
                files: {
                  [dirtyLegacyRel]: {
                    id: dirtyItem.id,
                    entityType: "item",
                    dbVersion: dirtyItem.version,
                    sha256: sha256(dirtyBaseline),
                    fmVersion: 4,
                  },
                },
                attachments: {},
              },
              null,
              2,
            ),
            "utf8",
          );
        }
        const resEmpty = exportVaultMirror(core, vaultDir, {
          overwriteDirty: true,
          onlyFiles: [dirtyLegacyRel],
        });
        expect(resEmpty.itemsWritten).toBe(1);
        expect(existsSync(migratedPath)).toBe(true);
        expect(existsSync(join(vaultDir, dirtyLegacyRel))).toBe(false);
        expect(existsSync(join(vaultDir, "Inbox"))).toBe(false);
      } finally {
        core.close();
      }
    }
  });
});
