import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatByteSize, MAX_FILE_BYTES } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import {
  addFile,
  copyNewFiles,
  extractStoredFileNames,
  findFile,
  inspectFilesHealth,
  listFilesWithSizes,
} from "../files.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("Files that belong to texts", () => {
  let dir: string;
  let filesDir: string;
  let core: B4WorkCore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-files-"));
    filesDir = join(dir, "data", "files");
    core = new B4WorkCore(join(dir, "data", "state.sqlite"));
  });

  afterEach(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const add = (name: string, text = "content") => addFile(core, { name, content: bytes(text) });
  const nameIn = (address: string) => address.split("/").at(-1);

  it("keeps a file and finds it again by its address", () => {
    const file = add("Offer (final).pdf", "an offer");
    expect(file).toEqual({
      address: expect.stringMatching(/^\/files\/[0-9a-f]{32}\/Offer-final.pdf$/),
      name: "Offer (final).pdf",
      sizeBytes: 8,
    });
    const path = findFile(core.filesDir, file.address);
    expect(path && readFileSync(path, "utf8")).toBe("an offer");
  });

  it("keeps the same file once, whatever it is called", () => {
    const first = add("one.txt", "same");
    const second = add("two.txt", "same");
    expect(nameIn(second.address)).toBe("two.txt");
    expect(findFile(core.filesDir, second.address)).toBe(findFile(core.filesDir, first.address));
    add("other.txt", "different");
    expect(readdirSync(filesDir)).toHaveLength(2);
  });

  it("makes names that work in every address and on every disk", () => {
    const cases: Record<string, string> = {
      "Bildschirmfoto 2026-12-24 um 14.32.10.PNG": "Bildschirmfoto-2026-12-24-um-14.32.10.png",
      "Über uns & mehr (2).pdf": "Über-uns-mehr-2.pdf",
      "日本語.txt": "日本語.txt",
      "C:\\Users\\alex\\notes.txt": "notes.txt",
      "../../state.sqlite": "state.sqlite",
      "a/b/c.txt": "c.txt",
      ".env": "file.env",
      "...": "file",
      "???.png": "file.png",
      README: "README",
      "v1.2 ": "v1.2",
      "archive.tar.gz": "archive.tar.gz",
      "100%.pdf": "100.pdf",
      "evil\u202egnp.exe": "evil-gnp.exe",
    };
    for (const [given, expected] of Object.entries(cases)) {
      const { address } = add(given);
      expect(nameIn(address), given).toBe(expected);
      expect(findFile(core.filesDir, address), given).not.toBeNull();
    }
  });

  it("shortens long names without losing what kind of file it is", () => {
    const { address, name } = add(`${"long name ".repeat(40)}.pdf`);
    expect(nameIn(address)).toMatch(/^(?:long-name-)+long-name.pdf$/);
    expect(nameIn(address)?.length).toBeLessThan(70);
    expect(name).toMatch(/^(?:long name )+.pdf$/);
    expect(name.length).toBeLessThan(210);
    // Where the name is cut, it must not end in what looks like another kind
    const cut = add(`${"a".repeat(56)}.bcdefghijklmnop`);
    expect(findFile(core.filesDir, cut.address)).not.toBeNull();
  });

  it("only lets this user read them", () => {
    if (process.platform === "win32") return;
    const path = findFile(core.filesDir, add("diary.txt").address);
    expect(statSync(path ?? "").mode & 0o777).toBe(0o600);
    expect(statSync(filesDir).mode & 0o777).toBe(0o700);
  });

  it("refuses files that are empty or too large, and leaves nothing behind", () => {
    expect(() => add("nothing.txt", "")).toThrow("“nothing.txt” is empty.");
    const content = new Uint8Array(MAX_FILE_BYTES + 1);
    expect(() => addFile(core, { name: "holiday.mov", content })).toThrow(
      "“holiday.mov” is too large. Files can have up to 50 MB.",
    );
    expect(existsSync(filesDir)).toBe(false);
  });

  it("writes a file again that was cut short", () => {
    const { address } = add("photo.png", "a whole photo");
    const path = findFile(core.filesDir, address) ?? "";
    writeFileSync(path, "a who");
    add("photo.png", "a whole photo");
    expect(readFileSync(path, "utf8")).toBe("a whole photo");
  });

  it("finds nothing outside of its folder", () => {
    const { address } = add("notes.txt");
    const id = address.split("/")[2];
    for (const other of [
      `/files/${id}/../../state.sqlite`,
      `/files/${id}/..%2F..%2Fstate.sqlite`,
      `/files/${"0".repeat(32)}/notes.txt`,
      `/files/${id}/notes.png`,
      "/files/state.sqlite",
    ]) {
      expect(findFile(core.filesDir, other), other).toBeNull();
    }
    if (process.platform === "win32") return;
    const linked = "1".repeat(32);
    symlinkSync(join(dir, "data", "state.sqlite"), join(filesDir, `${linked}.txt`));
    expect(findFile(core.filesDir, `/files/${linked}/x.txt`)).toBeNull();
  });

  it("copies what another folder doesn't have yet", async () => {
    const copies = join(dir, "copies", "files");
    add("one.txt", "one");
    add("two.txt", "two");
    writeFileSync(join(filesDir, "notes of my own.txt"), "not from B4Work");
    expect(await copyNewFiles(filesDir, copies)).toEqual({ copied: 2, failed: [] });
    expect(readdirSync(copies)).toHaveLength(2);

    add("three.txt", "three");
    expect(await copyNewFiles(filesDir, copies)).toEqual({ copied: 1, failed: [] });
    expect(await copyNewFiles(filesDir, copies)).toEqual({ copied: 0, failed: [] });
    expect(await copyNewFiles(join(dir, "nowhere"), copies)).toEqual({ copied: 0, failed: [] });
  });

  it("copies no damaged file, but all others", async () => {
    const damaged = findFile(core.filesDir, add("one.txt", "one").address) ?? "";
    add("two.txt", "two");
    writeFileSync(damaged, "0ne");
    const copies = join(dir, "copies");
    mkdirSync(copies);
    const { copied, failed } = await copyNewFiles(filesDir, copies);
    expect(copied).toBe(1);
    expect(failed).toEqual([
      { filename: damaged.split(/[/\\]/).at(-1), error: "The file is damaged" },
    ]);
    expect(readdirSync(copies)).toHaveLength(1);
  });

  it("formats byte sizes cleanly across KB, MB, and GB", () => {
    expect(formatByteSize(0)).toBe("0 KB");
    expect(formatByteSize(1_500)).toBe("2 KB");
    expect(formatByteSize(12 * 1024 * 1024)).toBe("12.0 MB");
    expect(formatByteSize(Math.round(1.8 * 1024 * 1024 * 1024))).toBe("1.8 GB");
  });

  it("reports database and file sizes, sorts largest first, maps usages across every surface, and protects undoable/recent files", () => {
    const { space } = core.createSpace({ name: "Operations", template: "project" });
    core.setModuleConfig("pages", { globalMode: "enabled" });

    // 1. Large file used in an active item + comment (deduped to item once)
    const contract = add("lease-contract.pdf", "A".repeat(4000));
    const item = core.createItem({
      spaceId: space.id,
      title: "Renew office lease",
      description: `Signed copy: [lease-contract.pdf](${contract.address})`,
    });
    core.createItemComment({ itemId: item.id, kind: "note", body: `Check ${contract.address}` });

    // 2. Medium file used ONLY in a comment on an archived item
    const receipt = add("receipt.png", "B".repeat(2500));
    const archivedItem = core.createItem({
      spaceId: space.id,
      title: "Pay vendor invoice",
    });
    core.createItemComment({
      itemId: archivedItem.id,
      kind: "note",
      body: `![receipt](${receipt.address})`,
    });
    core.updateItem(archivedItem.id, { archivedAt: core.nowIso() });

    // 3. File used in an active page
    const diagram = add("architecture.svg", "C".repeat(3000));
    const page = core.createPage({
      spaceId: space.id,
      title: "System map",
      contentMd: `![diagram](${diagram.address})`,
    });

    // 4. File used ONLY in an older page revision (removed from current page text)
    const oldMockup = add("old-mockup.png", "D".repeat(2200));
    const revPage = core.createPage({
      spaceId: space.id,
      title: "Homepage design",
      contentMd: `![old](${oldMockup.address})`,
    });
    core.updatePage(revPage.id, { contentMd: "Replaced with final copy." });

    // 5. File used in a trashed page (MUST stay protected!)
    const trashedPic = add("trashed-photo.png", "E".repeat(1800));
    const trashedPage = core.createPage({
      spaceId: space.id,
      title: "Deleted scratchpad",
      contentMd: `![pic](${trashedPic.address})`,
    });
    core.deletePage(trashedPage.id);

    // 6. File used in a Space item template and a user page template
    const tplFile = add("checklist-guide.pdf", "F".repeat(1600));
    core.createSpaceItemTemplate({
      spaceId: space.id,
      name: "Onboarding",
      title: "New teammate",
      description: `[guide](${tplFile.address})`,
    });
    const pageTplFile = add("meeting-banner.png", "G".repeat(1500));
    core.createUserPageTemplate({
      name: "Weekly sync",
      contentMd: `![banner](${pageTplFile.address})`,
    });

    // 7. File removed from an item whose update event can STILL be undone
    const undoablePic = add("undoable-shot.png", "H".repeat(1400));
    const editedItem = core.createItem({
      spaceId: space.id,
      title: "Fix header spacing",
      description: `![shot](${undoablePic.address})`,
    });
    core.updateItem(editedItem.id, { description: "No picture needed" });

    // 8. File referenced ONLY in a rejected proposal (non-undoable) vs pending proposal
    const pendingFile = add("pending-spec.pdf", "I".repeat(1300));
    core.createProposal({
      spaceId: space.id,
      kind: "write",
      commandId: "items.create",
      title: "Add spec item",
      payload: { title: "Spec", description: `[spec](${pendingFile.address})` },
    });
    const rejectedFile = add("rejected-draft.pdf", "J".repeat(1200));
    const rejectedProposal = core.createProposal({
      spaceId: space.id,
      kind: "write",
      commandId: "items.create",
      title: "Add rejected draft",
      payload: { title: "Draft", description: `[draft](${rejectedFile.address})` },
    });
    core.rejectProposal(rejectedProposal.id);

    // 9. File pasted by mistake and never saved (one old >30d, one recent 5d)
    const oldOrphan = add("accidental-paste.png", "K".repeat(3500));
    const recentOrphan = add("recent-paste.png", "L".repeat(1100));

    // Backdate everything to 40 days ago EXCEPT recentOrphan (5 days ago)
    const now = new Date();
    const fortyDaysAgo = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000);
    const fiveDaysAgo = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000);
    for (const addr of [
      contract.address,
      receipt.address,
      diagram.address,
      oldMockup.address,
      trashedPic.address,
      tplFile.address,
      pageTplFile.address,
      undoablePic.address,
      pendingFile.address,
      rejectedFile.address,
      oldOrphan.address,
    ]) {
      const p = findFile(core.filesDir, addr);
      if (p) utimesSync(p, fortyDaysAgo, fortyDaysAgo);
    }
    const recentPath = findFile(core.filesDir, recentOrphan.address);
    if (recentPath) utimesSync(recentPath, fiveDaysAgo, fiveDaysAgo);

    // Non-B4Work file and symlink in filesDir must be ignored
    writeFileSync(join(filesDir, "README.txt"), "ignore me");
    if (process.platform !== "win32") {
      symlinkSync(join(dir, "data", "state.sqlite"), join(filesDir, `${"a".repeat(32)}.txt`));
    }

    const storage = core.getFileStorage();
    expect(storage.databaseSizeBytes).toBeGreaterThan(0);
    expect(storage.fileCount).toBe(12);
    expect(storage.totalBytes).toBe(
      4000 + 2500 + 3000 + 2200 + 1800 + 1600 + 1500 + 1400 + 1300 + 1200 + 3500 + 1100,
    );
    // Largest first!
    expect(storage.files.map((f) => f.sizeBytes)).toEqual([
      4000, 3500, 3000, 2500, 2200, 1800, 1600, 1500, 1400, 1300, 1200, 1100,
    ]);

    const byAddr = (addr: string) => {
      const stored = findFile(core.filesDir, addr)?.split(/[/\\]/).at(-1);
      return storage.files.find((f) => f.storedName === stored);
    };

    expect(byAddr(contract.address)).toMatchObject({
      name: "lease-contract.pdf",
      status: "used",
      usages: [
        {
          kind: "item",
          id: item.id,
          title: "Renew office lease",
          spaceName: "Operations",
        },
      ],
    });
    expect(byAddr(receipt.address)).toMatchObject({
      name: "receipt.png",
      status: "used",
      usages: [
        {
          kind: "item",
          id: archivedItem.id,
          title: "Pay vendor invoice",
          inComment: true,
          archived: true,
        },
      ],
    });
    expect(byAddr(diagram.address)).toMatchObject({
      name: "architecture.svg",
      status: "used",
      usages: [{ kind: "page", id: page.id, title: "System map", spaceName: "Operations" }],
    });
    expect(byAddr(oldMockup.address)).toMatchObject({
      name: "old-mockup.png",
      status: "used",
      usages: [{ kind: "page_revision", id: revPage.id, title: "Homepage design" }],
    });
    expect(byAddr(trashedPic.address)).toMatchObject({
      name: "trashed-photo.png",
      status: "used",
      usages: [{ kind: "page", id: trashedPage.id, title: "Deleted scratchpad", inTrash: true }],
    });
    expect(byAddr(tplFile.address)).toMatchObject({
      status: "used",
      usages: [{ kind: "item_template", title: "Onboarding", spaceName: "Operations" }],
    });
    expect(byAddr(pageTplFile.address)).toMatchObject({
      status: "used",
      usages: [{ kind: "page_template", title: "Weekly sync" }],
    });
    expect(byAddr(undoablePic.address)).toMatchObject({
      name: "undoable-shot.png",
      status: "undo_history",
      usages: [],
    });
    expect(byAddr(pendingFile.address)).toMatchObject({
      status: "used",
      usages: [{ kind: "proposal", title: "Add spec item" }],
    });
    expect(byAddr(rejectedFile.address)).toMatchObject({
      status: "unused",
      usages: [],
    });
    expect(byAddr(oldOrphan.address)).toMatchObject({
      name: null,
      status: "unused",
      usages: [],
    });
    expect(byAddr(recentOrphan.address)).toMatchObject({
      status: "recent_unused",
      usages: [],
    });

    expect(storage.unusedCount).toBe(2);
    expect(storage.unusedBytes).toBe(3500 + 1200);
    expect(storage.recentUnusedCount).toBe(1);
    expect(storage.recentUnusedBytes).toBe(1100);

    // Agent actors are blocked at the core layer
    expect(() => core.getFileStorage({ actor: { type: "agent", id: "claude" } })).toThrow(
      /Only a human user/,
    );
    expect(() => core.deleteUnusedFiles({ actor: { type: "agent", id: "claude" } })).toThrow(
      /Only a human user/,
    );

    // Re-uploading an old orphan refreshes its mtime so it won't be deleted right away
    add("re-added.png", "K".repeat(3500));
    const afterReupload = core.getFileStorage();
    expect(afterReupload.unusedCount).toBe(1);
    expect(afterReupload.recentUnusedCount).toBe(2);

    // Backdate oldOrphan again and run human cleanup
    const oldPath = findFile(core.filesDir, oldOrphan.address);
    if (oldPath) utimesSync(oldPath, fortyDaysAgo, fortyDaysAgo);

    const cleaned = core.deleteUnusedFiles();
    expect(cleaned.deletedCount).toBe(2);
    expect(cleaned.freedBytes).toBe(3500 + 1200);
    expect(cleaned.storage.fileCount).toBe(10);
    expect(cleaned.storage.unusedCount).toBe(0);
    expect(findFile(core.filesDir, oldOrphan.address)).toBeNull();
    expect(findFile(core.filesDir, rejectedFile.address)).toBeNull();
    // Every protected file is STILL on disk
    for (const kept of [
      contract.address,
      receipt.address,
      diagram.address,
      oldMockup.address,
      trashedPic.address,
      tplFile.address,
      pageTplFile.address,
      undoablePic.address,
      pendingFile.address,
      recentOrphan.address,
    ]) {
      expect(findFile(core.filesDir, kept), kept).not.toBeNull();
    }
  });

  it("inspectFilesHealth counts files and detects missing files mentioned in active/archived texts", () => {
    const present = add("diagram.png", "X".repeat(2048));
    const missingAddr = `/files/${"b".repeat(32)}/missing-contract.pdf`;
    const trashedMissingAddr = `/files/${"c".repeat(32)}/trashed-missing.png`;

    core.createItem({
      title: "Check files",
      description: `Has ${present.address}. Also see ${missingAddr}.`,
    });
    const trashed = core.createItem({
      title: "Deleted item",
      description: `Old ${trashedMissingAddr}`,
    });
    core.deleteItem(trashed.id);

    const tables = new Set(
      (
        core.conn.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name),
    );
    const health = inspectFilesHealth(core.conn.db, tables, core.filesDir);
    expect(health.fileCount).toBe(1);
    expect(health.totalBytes).toBe(2048);
    expect(health.missingFiles).toEqual([
      { storedName: `${"b".repeat(32)}.pdf`, name: "missing-contract.pdf" },
    ]);
  });

  it("refuses symlinked or non-directory files folders and enforces maxFileBytes in listFilesWithSizes and copyNewFiles", async () => {
    const small = add("small.txt", "ok-small");
    const large = add("bigger.txt", "X".repeat(512));
    const smallStored = findFile(core.filesDir, small.address)?.split(/[/\\]/).at(-1) ?? "";
    const largeStored = findFile(core.filesDir, large.address)?.split(/[/\\]/).at(-1) ?? "";

    // 1. listFilesWithSizes enforces maxBytes and ignores symlinked root dir
    expect(listFilesWithSizes(filesDir, { maxBytes: 128 }).map((f) => f.filename)).toEqual([
      smallStored,
    ]);
    if (process.platform !== "win32") {
      const symlinkSrc = join(dir, "symlink-src-files");
      symlinkSync(filesDir, symlinkSrc);
      expect(listFilesWithSizes(symlinkSrc)).toEqual([]);
      await expect(copyNewFiles(symlinkSrc, join(dir, "dest-1"))).rejects.toThrow(/symbolic link/i);
    }

    // 2. copyNewFiles rejects symlinked or non-directory destination BEFORE mkdir/writing
    const outsideTarget = join(dir, "outside-dest");
    mkdirSync(outsideTarget, { recursive: true });
    if (process.platform !== "win32") {
      const symlinkDest = join(dir, "symlink-dest-files");
      symlinkSync(outsideTarget, symlinkDest);
      await expect(copyNewFiles(filesDir, symlinkDest)).rejects.toThrow(/symbolic link/i);
      expect(readdirSync(outsideTarget)).toEqual([]);
    }
    const fileAsDest = join(dir, "not-a-dir");
    writeFileSync(fileAsDest, "plain-file", "utf8");
    await expect(copyNewFiles(filesDir, fileAsDest)).rejects.toThrow(/non-directory/i);

    // 3. copyNewFiles enforces maxFileBytes, reporting oversized files in `failed` without copying them
    const boundedDest = join(dir, "bounded-dest");
    const result = await copyNewFiles(filesDir, boundedDest, { maxFileBytes: 128 });
    expect(result.copied).toBe(1);
    expect(result.failed).toEqual([
      { filename: largeStored, error: "File exceeds maximum allowed size" },
    ]);
    expect(readdirSync(boundedDest)).toEqual([smallStored]);
  });

  it("extracts and protects used files wrapped in Markdown delimiters or with parenthesized/underscored filenames", () => {
    const fBacktick = add("inline-code.pdf", "file-backtick");
    const fStar = add("italic-bold.pdf", "file-star");
    const fTilde = add("strike.pdf", "file-tilde");
    const fPipe = add("table-cell.pdf", "file-pipe");
    const fUnderscoreWrap = add("emph-under.pdf", "file-uwrap");
    const fUnderscoreName = add("my_file_v2.pdf", "file-uname");
    const fParens = add("Offer.pdf", "file-parens");
    const fNestedParens = add("Photo.png", "file-nested-parens");
    const fProseParens = add("summary.txt", "file-prose-parens");

    const idOfAddr = (addr: string) => addr.split("/")[2] ?? "";
    const parensAddr = `/files/${idOfAddr(fParens.address)}/Offer(1).pdf`;
    const nestedParensAddr = `/files/${idOfAddr(fNestedParens.address)}/Photo_(final)_((2)).png`;
    const proseParensAddr = `/files/${idOfAddr(fProseParens.address)}/summary(v2).txt`;

    const body = [
      `Inline code: \`${fBacktick.address}\``,
      `Emphasis: *${fStar.address}* and **${fStar.address}**`,
      `Strike: ~~${fTilde.address}~~`,
      `| Col | ${fPipe.address}|`,
      `Underscore emph: _${fUnderscoreWrap.address}_ and __${fUnderscoreWrap.address}__`,
      `Legitimate underscores: ${fUnderscoreName.address}`,
      `Parenthesized Markdown link: [Offer](${parensAddr}).`,
      `Nested parens image: ![Photo](${nestedParensAddr})`,
      `Prose parens with punctuation: (see ${proseParensAddr}.)`,
    ].join("\n");

    const extracted = extractStoredFileNames(body);
    for (const expectedStored of [
      `${idOfAddr(fBacktick.address)}.pdf`,
      `${idOfAddr(fStar.address)}.pdf`,
      `${idOfAddr(fTilde.address)}.pdf`,
      `${idOfAddr(fPipe.address)}.pdf`,
      `${idOfAddr(fUnderscoreWrap.address)}.pdf`,
      `${idOfAddr(fUnderscoreName.address)}.pdf`,
      `${idOfAddr(fParens.address)}.pdf`,
      `${idOfAddr(fNestedParens.address)}.png`,
      `${idOfAddr(fProseParens.address)}.txt`,
    ]) {
      expect(extracted.has(expectedStored), expectedStored).toBe(true);
    }

    core.createItem({ title: "Markdown file formats", description: body });

    // Backdate every file > 30 days so any missed reference would be falsely deleted by deleteUnusedFiles!
    const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    const allFiles = [
      fBacktick,
      fStar,
      fTilde,
      fPipe,
      fUnderscoreWrap,
      fUnderscoreName,
      fParens,
      fNestedParens,
      fProseParens,
    ];
    for (const f of allFiles) {
      const p = findFile(core.filesDir, f.address);
      if (p) utimesSync(p, fortyDaysAgo, fortyDaysAgo);
    }

    const storage = core.getFileStorage();
    expect(storage.fileCount).toBe(allFiles.length);
    expect(storage.unusedCount).toBe(0);
    expect(storage.files.every((f) => f.status === "used")).toBe(true);

    const cleanup = core.deleteUnusedFiles();
    expect(cleanup.deletedCount).toBe(0);
    for (const f of allFiles) {
      expect(findFile(core.filesDir, f.address), f.name).not.toBeNull();
    }

    const tables = new Set(
      (
        core.conn.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name),
    );
    const health = inspectFilesHealth(core.conn.db, tables, core.filesDir);
    expect(health.missingFiles).toEqual([]);
  });
});
