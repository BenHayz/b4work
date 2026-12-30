import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { B4WorkError } from "../errors.ts";
import { exportVaultMirror, importVaultMirror } from "../mirror.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "b4work-mirror-176-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function listEntityMarkdownFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, relBase: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      const rel = relBase ? join(relBase, entry.name) : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile() && entry.name.endsWith(".md") && rel !== "B4WORK_INDEX.md") {
        out.push(rel);
      }
    }
  };
  if (existsSync(root)) walk(root, "");
  return out.sort();
}

function copySqliteDb(srcDbPath: string, dstDbPath: string): void {
  // Checkpoint WAL by opening & closing via B4WorkCore before copying, or copy directly after close.
  mkdirSync(dirname(dstDbPath), { recursive: true });
  copyFileSync(srcDbPath, dstDbPath);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Vault Mirror local DB state (Issue #176 — two databases, one shared folder)", () => {
  it("never empties or overwrites another B4Work's 71-file folder from a new empty B4Work (with or without manifest)", () => {
    const workDir = makeTempDir();
    const vaultDir = join(workDir, "shared-vault");
    const core1 = new B4WorkCore(join(workDir, "data1", "db1.sqlite"));
    const core2 = new B4WorkCore(join(workDir, "data2", "db2.sqlite"));

    try {
      const spWork = core1.createSpace({ name: "Work", template: "project" });
      const spHome = core1.createSpace({ name: "Home", template: "life_area" });

      // Create 50 pages + 21 items = 71 entity files on B4Work #1
      for (let i = 1; i <= 25; i += 1) {
        core1.createPage({
          spaceId: spWork.space.id,
          title: `Work Note ${i}`,
          contentMd: `Work body ${i}`,
        });
      }
      for (let i = 1; i <= 24; i += 1) {
        core1.createPage({
          spaceId: null,
          title: `General Note ${i}`,
          contentMd: `General body ${i}`,
        });
      }
      core1.createPage({
        spaceId: null,
        kind: "daily_log",
        dateKey: "2026-12-20",
        title: "Daily 2026-12-20",
        contentMd: "Daily reflection",
      });
      for (let i = 1; i <= 11; i += 1) {
        core1.createItem({
          spaceId: spHome.space.id,
          title: `Home Task ${i}`,
          description: `Details ${i}`,
        });
      }
      for (let i = 1; i <= 10; i += 1) {
        core1.createItem({
          spaceId: null,
          title: `Loose Task ${i}`,
          description: `Loose details ${i}`,
        });
      }

      const exp1 = exportVaultMirror(core1, vaultDir);
      expect(exp1.pagesWritten).toBe(50);
      expect(exp1.itemsWritten).toBe(21);
      const filesBefore = listEntityMarkdownFiles(vaultDir);
      expect(filesBefore).toHaveLength(71);

      // New & empty B4Work #2 runs dry-run and real Write files -> ZERO deleted, all 71 reported cleanly
      const dry2 = exportVaultMirror(core2, vaultDir, { dryRun: true });
      expect(dry2.pagesWritten).toBe(0);
      expect(dry2.itemsWritten).toBe(0);
      expect(dry2.removedStaleFiles).toEqual([]);
      expect(dry2.renamedFiles).toEqual([]);
      expect(dry2.unknownPageFiles).toHaveLength(50);
      expect(dry2.unknownItemFiles).toHaveLength(21);

      const exp2 = exportVaultMirror(core2, vaultDir);
      expect(exp2.pagesWritten).toBe(0);
      expect(exp2.itemsWritten).toBe(0);
      expect(exp2.removedStaleFiles).toEqual([]);
      expect(exp2.unknownPageFiles).toHaveLength(50);
      expect(exp2.unknownItemFiles).toHaveLength(21);
      expect(listEntityMarkdownFiles(vaultDir)).toEqual(filesBefore);

      // Even without `.b4work-mirror.json`, B4Work #2 still leaves all 71 untouched and reports them
      unlinkSync(join(vaultDir, ".b4work-mirror.json"));
      const exp2NoManifest = exportVaultMirror(core2, vaultDir);
      expect(exp2NoManifest.removedStaleFiles).toEqual([]);
      expect(exp2NoManifest.unknownPageFiles).toHaveLength(50);
      expect(exp2NoManifest.unknownItemFiles).toHaveLength(21);
      expect(listEntityMarkdownFiles(vaultDir)).toEqual(filesBefore);

      // Bring in changes (default importNewPages: false) does NOT pretend "nothing new" — reports all 71 foreign files
      const imp2Default = importVaultMirror(core2, vaultDir);
      expect(imp2Default.unchanged).toBe(0);
      expect(imp2Default.unknownPageFiles).toHaveLength(50);
      expect(imp2Default.unknownItemFiles).toHaveLength(21);
    } finally {
      core1.close();
      core2.close();
    }
  });

  it("protects newer files and diverged edits when an older backup writes to a newer folder, fixes conflict wording, and supports Overwrite all", () => {
    const workDir = makeTempDir();
    const vaultDir = join(workDir, "shared-vault");
    const db1Path = join(workDir, "data1", "db1.sqlite");
    const db2Path = join(workDir, "data2", "db2-older-backup.sqlite");

    let core1 = new B4WorkCore(db1Path);
    let planId: string;
    let notesId: string;
    let spSlug: string;
    try {
      const sp = core1.createSpace({ name: "Studio", template: "project" });
      spSlug = sp.space.slug;
      const plan = core1.createPage({
        spaceId: sp.space.id,
        title: "Plan",
        contentMd: "Plan v1",
      });
      const notes = core1.createPage({
        spaceId: sp.space.id,
        title: "Notes",
        contentMd: "Notes v1",
      });
      core1.createItem({
        spaceId: sp.space.id,
        title: "Baseline Task",
        description: "Baseline",
      });
      planId = plan.id;
      notesId = notes.id;
      exportVaultMirror(core1, vaultDir);
    } finally {
      core1.close();
    }

    // Take backup of DB #1 right here -> DB #2 is this older backup
    copySqliteDb(db1Path, db2Path);

    // Advance DB #1: bump Plan to v7, Notes to v2, and add a new page + new item after the backup
    core1 = new B4WorkCore(db1Path);
    let newPageRel: string;
    let newItemRel: string;
    try {
      for (let v = 2; v <= 7; v += 1) {
        core1.updatePage(planId, { contentMd: `Plan v${v} from computer 1` });
      }
      core1.updatePage(notesId, { contentMd: "Notes v2 from computer 1" });
      const sp = core1.listSpaces()[0];
      if (!sp) throw new Error("Expected Studio space");
      const newerPage = core1.createPage({
        spaceId: sp.id,
        title: "After Backup Page",
        contentMd: "Created after backup",
      });
      const newerItem = core1.createItem({
        spaceId: sp.id,
        title: "After Backup Item",
        description: "Created after backup",
      });
      newPageRel = join(
        "Spaces",
        spSlug,
        "Pages",
        `after-backup-page-${newerPage.id.slice(0, 8)}.md`,
      );
      newItemRel = join(
        "Spaces",
        spSlug,
        "Items",
        `after-backup-item-${newerItem.id.slice(0, 8)}.md`,
      );
      exportVaultMirror(core1, vaultDir);
    } finally {
      core1.close();
    }

    const planRel = join("Spaces", spSlug, "Pages", `plan-${planId.slice(0, 8)}.md`);
    const notesRel = join("Spaces", spSlug, "Pages", `notes-${notesId.slice(0, 8)}.md`);

    const core2 = new B4WorkCore(db2Path);
    try {
      // Older backup clicks Write files -> deletes ZERO newer files and does NOT overwrite Plan v7 or Notes v2
      const exp2 = exportVaultMirror(core2, vaultDir);
      expect(exp2.removedStaleFiles).toEqual([]);
      expect(exp2.unknownPageFiles).toEqual([newPageRel]);
      expect(exp2.unknownItemFiles).toEqual([newItemRel]);
      expect(exp2.preservedDirtyFiles.sort()).toEqual([notesRel, planRel].sort());
      expect(existsSync(join(vaultDir, newPageRel))).toBe(true);
      expect(existsSync(join(vaultDir, newItemRel))).toBe(true);
      expect(readFileSync(join(vaultDir, planRel), "utf8")).toContain("Plan v7 from computer 1");
      expect(readFileSync(join(vaultDir, notesRel), "utf8")).toContain("Notes v2 from computer 1");

      // Bringing in Plan without force reports the fixed non-reversed conflict sentence
      const impCheck = importVaultMirror(core2, vaultDir, { onlyFiles: [planRel] });
      expect(impCheck.conflicts).toHaveLength(1);
      expect(impCheck.conflicts[0]?.reason).toBe("Page changed in folder (file v7 vs B4Work v1)");

      // "Use the file" (force: true) brings in Plan v7 cleanly
      const impUse = importVaultMirror(core2, vaultDir, { force: true, onlyFiles: [planRel] });
      expect(impUse.pagesUpdated).toBe(1);
      expect(impUse.conflicts).toEqual([]);
      expect(core2.getPage(planId)?.contentMd).toBe("Plan v7 from computer 1");

      // "Overwrite all" (overwriteDirty: true) overwrites diverged Notes with DB #2's older text,
      // while STILL keeping newer unknown page & item untouched on disk!
      const expOverwriteAll = exportVaultMirror(core2, vaultDir, { overwriteDirty: true });
      expect(expOverwriteAll.preservedDirtyFiles).toEqual([]);
      expect(expOverwriteAll.removedStaleFiles).toEqual([]);
      expect(readFileSync(join(vaultDir, notesRel), "utf8")).toContain("Notes v1");
      expect(existsSync(join(vaultDir, newPageRel))).toBe(true);
      expect(existsSync(join(vaultDir, newItemRel))).toBe(true);
    } finally {
      core2.close();
    }
  });

  it("detects same-version divergent edits on two computers (both at version 2) with local state AND on first run after upgrade", () => {
    for (const simulateUpgrade of [false, true]) {
      const workDir = makeTempDir();
      const vaultDir = join(workDir, "shared-vault");
      const db1Path = join(workDir, "data1", "db1.sqlite");
      const db2Path = join(workDir, "data2", "db2.sqlite");

      let core1 = new B4WorkCore(db1Path);
      let planId: string;
      try {
        const plan = core1.createPage({
          spaceId: null,
          title: "Plan",
          contentMd: "Initial text",
        });
        planId = plan.id;
        exportVaultMirror(core1, vaultDir);
      } finally {
        core1.close();
      }

      copySqliteDb(db1Path, db2Path);

      core1 = new B4WorkCore(db1Path);
      const core2 = new B4WorkCore(db2Path);
      try {
        if (simulateUpgrade) {
          core2.conn.db.prepare("DELETE FROM mirror_state").run();
        }

        // Both computers edit "Plan" independently -> BOTH reach version 2!
        core1.updatePage(planId, { contentMd: "Written on the first computer" });
        exportVaultMirror(core1, vaultDir);

        core2.updatePage(planId, { contentMd: "Written on the second computer" });
        expect(core1.getPage(planId)?.version).toBe(2);
        expect(core2.getPage(planId)?.version).toBe(2);

        const planRel = join("Spaces", "personal", "Pages", `plan-${planId.slice(0, 8)}.md`);

        // Export on computer #2 MUST NOT overwrite computer #1's text!
        const exp2 = exportVaultMirror(core2, vaultDir);
        expect(exp2.preservedDirtyFiles).toEqual([planRel]);
        expect(readFileSync(join(vaultDir, planRel), "utf8")).toContain(
          "Written on the first computer",
        );

        // Import on computer #2 (without force) MUST NOT silently overwrite computer #2's local text!
        const imp2 = importVaultMirror(core2, vaultDir);
        expect(imp2.pagesUpdated).toBe(0);
        expect(imp2.conflicts).toHaveLength(1);
        expect(imp2.conflicts[0]?.reason).toContain("both v2");
        expect(core2.getPage(planId)?.contentMd).toBe("Written on the second computer");

        // Explicit "Use the file" (force: true) accepts computer #1's text
        const impForce = importVaultMirror(core2, vaultDir, { force: true, onlyFiles: [planRel] });
        expect(impForce.pagesUpdated).toBe(1);
        expect(core2.getPage(planId)?.contentMd).toBe("Written on the first computer");
      } finally {
        core1.close();
        core2.close();
      }
    }
  });

  it("handles renamed pages cleanly: normal rename is not counted as removed, and stale B4Work #2 never wipes or duplicates B4Work #1's renamed file", () => {
    const workDir = makeTempDir();
    const vaultDir = join(workDir, "shared-vault");
    const db1Path = join(workDir, "data1", "db1.sqlite");
    const db2Path = join(workDir, "data2", "db2.sqlite");

    let core1 = new B4WorkCore(db1Path);
    let pageAId: string;
    let pageBId: string;
    try {
      pageAId = core1.createPage({ spaceId: null, title: "Old Alpha", contentMd: "Alpha" }).id;
      pageBId = core1.createPage({ spaceId: null, title: "Old Beta", contentMd: "Beta" }).id;
      exportVaultMirror(core1, vaultDir);
    } finally {
      core1.close();
    }

    copySqliteDb(db1Path, db2Path);

    const oldAlphaRel = join("Spaces", "personal", "Pages", `old-alpha-${pageAId.slice(0, 8)}.md`);
    const newAlphaRel = join("Spaces", "personal", "Pages", `new-alpha-${pageAId.slice(0, 8)}.md`);
    const oldBetaRel = join("Spaces", "personal", "Pages", `old-beta-${pageBId.slice(0, 8)}.md`);
    const newBetaRel = join("Spaces", "personal", "Pages", `new-beta-${pageBId.slice(0, 8)}.md`);

    core1 = new B4WorkCore(db1Path);
    const core2 = new B4WorkCore(db2Path);
    try {
      // Rename both pages on computer #1 -> counted in renamedFiles, NOT removedStaleFiles!
      core1.updatePage(pageAId, { title: "New Alpha" });
      core1.updatePage(pageBId, { title: "New Beta" });

      const dry1 = exportVaultMirror(core1, vaultDir, { dryRun: true });
      expect(dry1.removedStaleFiles).toEqual([]);
      expect(dry1.renamedFiles?.sort()).toEqual([oldAlphaRel, oldBetaRel].sort());

      const exp1 = exportVaultMirror(core1, vaultDir);
      expect(exp1.removedStaleFiles).toEqual([]);
      expect(exp1.renamedFiles?.sort()).toEqual([oldAlphaRel, oldBetaRel].sort());
      expect(existsSync(join(vaultDir, newAlphaRel))).toBe(true);
      expect(existsSync(join(vaultDir, oldAlphaRel))).toBe(false);

      // Stale computer #2 (still has Old Alpha & Old Beta) clicks Write files:
      // NEVER deletes New Alpha / New Beta and NEVER creates duplicate Old Alpha / Old Beta files!
      const exp2 = exportVaultMirror(core2, vaultDir);
      expect(exp2.removedStaleFiles).toEqual([]);
      expect(exp2.preservedDirtyFiles.sort()).toEqual([newAlphaRel, newBetaRel].sort());
      expect(existsSync(join(vaultDir, newAlphaRel))).toBe(true);
      expect(existsSync(join(vaultDir, newBetaRel))).toBe(true);
      expect(existsSync(join(vaultDir, oldAlphaRel))).toBe(false);
      expect(existsSync(join(vaultDir, oldBetaRel))).toBe(false);

      // Computer #2 accepts New Alpha via "Use the file"
      const impAlpha = importVaultMirror(core2, vaultDir, {
        force: true,
        onlyFiles: [newAlphaRel],
      });
      expect(impAlpha.pagesUpdated).toBe(1);
      expect(core2.getPage(pageAId)?.title).toBe("New Alpha");

      // Computer #2 overwrites New Beta with its own Old Beta cleanly (no lingering New Beta duplicate!)
      const expBeta = exportVaultMirror(core2, vaultDir, {
        overwriteDirty: true,
        onlyFiles: [newBetaRel],
      });
      expect(expBeta.pagesWritten).toBe(1);
      expect(expBeta.renamedFiles).toEqual([newBetaRel]);
      expect(expBeta.removedStaleFiles).toEqual([]);
      expect(existsSync(join(vaultDir, oldBetaRel))).toBe(true);
      expect(existsSync(join(vaultDir, newBetaRel))).toBe(false);
    } finally {
      core1.close();
      core2.close();
    }
  });

  it("imports another B4Work's pages keeping original IDs without duplicating on subsequent syncs, keeps items in folder, and stays safe after Undo", () => {
    const workDir = makeTempDir();
    const vaultDir = join(workDir, "shared-vault");
    const core1 = new B4WorkCore(join(workDir, "data1", "db1.sqlite"));
    const core2 = new B4WorkCore(join(workDir, "data2", "db2.sqlite"));
    const core3 = new B4WorkCore(join(workDir, "data3", "db3-undo.sqlite"));

    try {
      const spWork1 = core1.createSpace({ name: "Work", template: "project" });
      const spSecret1 = core1.createSpace({ name: "Secret", template: "project" });
      // Computer #2 has Space "Work" (same slug), but does NOT have Space "Secret"
      const spWork2 = core2.createSpace({ name: "Work", template: "project" });

      const workPage = core1.createPage({
        spaceId: spWork1.space.id,
        title: "Work Roadmap",
        contentMd: "Work milestones",
      });
      const secretPage = core1.createPage({
        spaceId: spSecret1.space.id,
        title: "Secret Spec",
        contentMd: "Secret details",
      });
      const globalPage = core1.createPage({
        spaceId: null,
        title: "Handbook",
        contentMd: "Handbook v1",
      });
      const dailyPage = core1.createPage({
        spaceId: null,
        kind: "daily_log",
        dateKey: "2026-12-22",
        title: "Dec 22",
        contentMd: "Daily log notes",
      });
      const item1 = core1.createItem({
        spaceId: spWork1.space.id,
        title: "Follow up",
        description: "Item from computer 1",
      });
      const item2 = core1.createItem({
        spaceId: null,
        title: "Loose chore",
        description: "Loose item",
      });

      exportVaultMirror(core1, vaultDir);
      const workPagePath = join(
        vaultDir,
        "Spaces",
        "work",
        "Pages",
        `work-roadmap-${workPage.id.slice(0, 8)}.md`,
      );
      const secretPagePath = join(
        vaultDir,
        "Spaces",
        "secret",
        "Pages",
        `secret-spec-${secretPage.id.slice(0, 8)}.md`,
      );
      const workPageRawBefore = readFileSync(workPagePath, "utf8");

      // Computer #2 imports with importNewPages: true -> ALL 4 pages come in keeping their EXACT original IDs!
      const imp2 = importVaultMirror(core2, vaultDir, { importNewPages: true });
      expect(imp2.pagesCreated).toBe(4);
      expect(imp2.conflicts).toEqual([]);
      expect(imp2.unknownPageFiles).toEqual([]);
      expect(imp2.unknownItemFiles).toHaveLength(2);

      expect(core2.getPage(workPage.id)?.spaceId).toBe(spWork2.space.id);
      expect(core2.getPage(workPage.id)?.contentMd).toBe("Work milestones");
      const personalSpace2 = core2.listSpaces().find((s) => s.slug === "personal");
      expect(core2.getPage(secretPage.id)?.spaceId).toBe(personalSpace2?.id); // fallback to Personal Space when Space doesn't exist here
      expect(core2.getPage(globalPage.id)?.contentMd).toBe("Handbook v1");
      expect(core2.getPage(dailyPage.id)?.kind).toBe("daily_log");
      expect(core2.getPage(dailyPage.id)?.dateKey).toBe("2026-12-22");

      // Items stay untouched in the folder and are NOT created on computer #2
      expect(core2.getItem(item1.id)).toBeNull();
      expect(core2.getItem(item2.id)).toBeNull();
      expect(
        existsSync(
          join(vaultDir, "Spaces", "work", "Items", `follow-up-${item1.id.slice(0, 8)}.md`),
        ),
      ).toBe(true);

      // Computer #1's disk file wasn't overwritten during computer #2's import
      expect(readFileSync(workPagePath, "utf8")).toBe(workPageRawBefore);

      // Subsequent Bring in changes on BOTH computers produce ZERO duplicates & ZERO conflicts
      const imp2Again = importVaultMirror(core2, vaultDir, { importNewPages: true });
      expect(imp2Again.pagesCreated).toBe(0);
      expect(imp2Again.pagesUpdated).toBe(0);
      expect(imp2Again.conflicts).toEqual([]);
      expect(imp2Again.unknownItemFiles).toHaveLength(2);
      expect(core2.listAllPagesForExport()).toHaveLength(4);

      const imp1Again = importVaultMirror(core1, vaultDir, { importNewPages: true });
      expect(imp1Again.pagesCreated).toBe(0);
      expect(imp1Again.pagesUpdated).toBe(0);
      expect(imp1Again.conflicts).toEqual([]);

      // Unmodified Write files on computer #2 leaves computer #1's Space file untouched in place!
      const exp2Unmodified = exportVaultMirror(core2, vaultDir);
      expect(exp2Unmodified.removedStaleFiles).toEqual([]);
      expect(exp2Unmodified.renamedFiles).toEqual([]);
      expect(existsSync(secretPagePath)).toBe(true);

      // Now computer #2 edits Handbook and writes -> computer #1 detects the edit without duplicating!
      core2.updatePage(globalPage.id, { contentMd: "Handbook v2 from computer 2" });
      const exp2Edit = exportVaultMirror(core2, vaultDir);
      expect(exp2Edit.pagesWritten).toBe(1);
      const exp1Check = exportVaultMirror(core1, vaultDir);
      expect(exp1Check.preservedDirtyFiles).toEqual([
        join("Spaces", "personal", "Pages", `handbook-${globalPage.id.slice(0, 8)}.md`),
      ]);
      const imp1Accept = importVaultMirror(core1, vaultDir, { force: true });
      expect(imp1Accept.pagesUpdated).toBe(1);
      expect(core1.getPage(globalPage.id)?.contentMd).toBe("Handbook v2 from computer 2");
      expect(core1.listAllPagesForExport()).toHaveLength(4);

      // Undo safety: computer #3 imports computer #1's pages, clicks Undo, then clicks Write files ->
      // ZERO of computer #1's files are deleted from the folder!
      const filesBeforeUndo = listEntityMarkdownFiles(vaultDir);
      const imp3 = importVaultMirror(core3, vaultDir, { importNewPages: true });
      expect(imp3.pagesCreated).toBe(4);
      expect(imp3.batchId).toBeTruthy();
      core3.undoBatch(imp3.batchId as string);
      expect(core3.listAllPagesForExport()).toHaveLength(0);
      const exp3AfterUndo = exportVaultMirror(core3, vaultDir);
      expect(exp3AfterUndo.removedStaleFiles).toEqual([]);
      expect(listEntityMarkdownFiles(vaultDir)).toEqual(filesBeforeUndo);
    } finally {
      core1.close();
      core2.close();
      core3.close();
    }
  });

  it("still prunes files when the same B4Work deletes/archives entities or deletes a Space, while keeping hand-edited files safe", () => {
    const workDir = makeTempDir();
    const vaultDir = join(workDir, "vault");
    const core = new B4WorkCore(join(workDir, "data", "db.sqlite"));
    try {
      const spKeep = core.createSpace({ name: "Keep", template: "project" });
      const spDrop = core.createSpace({ name: "Drop", template: "project" });

      const delPage = core.createPage({
        spaceId: spKeep.space.id,
        title: "Delete Page",
        contentMd: "bye",
      });
      const dirtyDelPage = core.createPage({
        spaceId: spKeep.space.id,
        title: "Dirty Delete Page",
        contentMd: "initial",
      });
      const delItem = core.createItem({ spaceId: spKeep.space.id, title: "Delete Item" });
      const archItem = core.createItem({ spaceId: spKeep.space.id, title: "Archive Item" });
      const dropSpacePage = core.createPage({
        spaceId: spDrop.space.id,
        title: "Space Page",
        contentMd: "in dropped space",
      });
      const dropSpaceItem = core.createItem({ spaceId: spDrop.space.id, title: "Space Item" });

      exportVaultMirror(core, vaultDir);

      const dirtyDelRel = join(
        "Spaces",
        "keep",
        "Pages",
        `dirty-delete-page-${dirtyDelPage.id.slice(0, 8)}.md`,
      );
      writeFileSync(
        join(vaultDir, dirtyDelRel),
        `${readFileSync(join(vaultDir, dirtyDelRel), "utf8")}\nUnsaved hand edit`,
        "utf8",
      );

      core.deletePage(delPage.id);
      core.deletePage(dirtyDelPage.id);
      core.deleteItem(delItem.id);
      core.updateItem(archItem.id, { archivedAt: core.nowIso() });
      core.deleteSpace(spDrop.space.id);

      const dry = exportVaultMirror(core, vaultDir, { dryRun: true });
      expect(dry.removedStaleFiles).toHaveLength(5);
      expect(dry.preservedDirtyFiles).toEqual([dirtyDelRel]);

      const real = exportVaultMirror(core, vaultDir);
      expect(real.removedStaleFiles.sort()).toEqual(dry.removedStaleFiles.sort());
      expect(real.preservedDirtyFiles).toEqual([dirtyDelRel]);
      expect(existsSync(join(vaultDir, dirtyDelRel))).toBe(true);
      expect(
        existsSync(
          join(
            vaultDir,
            "Spaces",
            "drop",
            "Pages",
            `space-page-${dropSpacePage.id.slice(0, 8)}.md`,
          ),
        ),
      ).toBe(false);
      expect(
        existsSync(
          join(
            vaultDir,
            "Spaces",
            "drop",
            "Items",
            `space-item-${dropSpaceItem.id.slice(0, 8)}.md`,
          ),
        ),
      ).toBe(false);
    } finally {
      core.close();
    }
  });

  it("bridges upgrades seamlessly from <=1.7.0 (empty mirror_state) while refusing to prune foreign entities", () => {
    const workDir = makeTempDir();
    const vaultDir = join(workDir, "vault");
    const core1 = new B4WorkCore(join(workDir, "data1", "db1.sqlite"));
    const core2 = new B4WorkCore(join(workDir, "data2", "db2.sqlite"));

    try {
      const pEdit = core1.createPage({ spaceId: null, title: "Edited In DB", contentMd: "v1" });
      const pDirty = core1.createPage({ spaceId: null, title: "Hand Edited", contentMd: "v1" });
      const pDel = core1.createPage({ spaceId: null, title: "Deleted In DB", contentMd: "v1" });
      exportVaultMirror(core1, vaultDir);

      // Foreign B4Work #2 also wrote a page + item into the same folder & manifest
      const fPage = core2.createPage({
        spaceId: null,
        title: "Other Mac Page",
        contentMd: "from mac 2",
      });
      const fItem = core2.createItem({
        spaceId: null,
        title: "Other Mac Item",
        description: "from mac 2",
      });
      exportVaultMirror(core2, vaultDir);

      // Simulate DB #1 just upgraded from v1.7.0 (no mirror_state rows yet)
      core1.conn.db.prepare("DELETE FROM mirror_state").run();

      core1.updatePage(pEdit.id, { contentMd: "v2 in DB" });
      core1.deletePage(pDel.id);
      const dirtyRel = join(
        "Spaces",
        "personal",
        "Pages",
        `hand-edited-${pDirty.id.slice(0, 8)}.md`,
      );
      writeFileSync(
        join(vaultDir, dirtyRel),
        `${readFileSync(join(vaultDir, dirtyRel), "utf8")}\nObsidian edit`,
        "utf8",
      );

      const exp = exportVaultMirror(core1, vaultDir);
      expect(exp.removedStaleFiles).toEqual([
        join("Spaces", "personal", "Pages", `deleted-in-db-${pDel.id.slice(0, 8)}.md`),
      ]);
      expect(exp.preservedDirtyFiles).toEqual([dirtyRel]);
      expect(exp.unknownPageFiles).toEqual([
        join("Spaces", "personal", "Pages", `other-mac-page-${fPage.id.slice(0, 8)}.md`),
      ]);
      expect(exp.unknownItemFiles).toEqual([
        join("Spaces", "personal", "Items", `other-mac-item-${fItem.id.slice(0, 8)}.md`),
      ]);
      expect(
        readFileSync(
          join(vaultDir, "Spaces", "personal", "Pages", `edited-in-db-${pEdit.id.slice(0, 8)}.md`),
          "utf8",
        ),
      ).toContain("v2 in DB");
      expect(
        existsSync(
          join(
            vaultDir,
            "Spaces",
            "personal",
            "Pages",
            `other-mac-page-${fPage.id.slice(0, 8)}.md`,
          ),
        ),
      ).toBe(true);
      expect(
        existsSync(
          join(
            vaultDir,
            "Spaces",
            "personal",
            "Items",
            `other-mac-item-${fItem.id.slice(0, 8)}.md`,
          ),
        ),
      ).toBe(true);
    } finally {
      core1.close();
      core2.close();
    }
  });

  it("validates explicit page IDs and rejects duplicates (including soft-deleted IDs)", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const explicitId = "11111111-2222-3333-4444-555555555555";
      const created = core.createPage({
        id: explicitId,
        spaceId: null,
        title: "Explicit ID Page",
        contentMd: "Hello",
      });
      expect(created.id).toBe(explicitId);

      // Invalid IDs fail validation
      expect(() =>
        core.createPage({ id: "../evil", spaceId: null, title: "Bad", contentMd: "" }),
      ).toThrow(B4WorkError);
      expect(() =>
        core.createPage({ id: "   ", spaceId: null, title: "Bad", contentMd: "" }),
      ).toThrow(B4WorkError);

      // Duplicate active ID fails with CONFLICT
      expect(() =>
        core.createPage({ id: explicitId, spaceId: null, title: "Dup", contentMd: "" }),
      ).toThrow(B4WorkError);

      // Duplicate soft-deleted ID also fails with CONFLICT
      core.deletePage(explicitId);
      expect(() =>
        core.createPage({ id: explicitId, spaceId: null, title: "Resurrect?", contentMd: "" }),
      ).toThrow(B4WorkError);
    } finally {
      core.close();
    }
  });
});
