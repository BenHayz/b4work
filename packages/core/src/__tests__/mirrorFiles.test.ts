import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MAX_FILE_BYTES } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { B4WorkError } from "../errors.ts";
import { addFile, findFile } from "../files.ts";
import { exportVaultMirror, importVaultMirror } from "../mirror.ts";
import { FolderFiles, isSafeVaultRelPath, readVaultFileBytesSafe } from "../mirrorFiles.ts";

describe("Files in the Markdown folder", () => {
  let dir: string;
  let folder: string;
  let core: B4WorkCore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-folder-files-"));
    folder = join(dir, "vault");
    core = new B4WorkCore(join(dir, "data", "state.sqlite"));
  });

  afterEach(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const add = (name: string, content = `the content of ${name}`) =>
    addFile(core, { name, content: new TextEncoder().encode(content) }).address;
  const stored = (address: string) => readFileSync(findFile(core.filesDir, address) ?? "", "utf8");
  /** The end that a copy gets, so that two files with the same name fit in one folder. */
  const mark = (address: string) => address.split("/")[2]?.slice(0, 8);

  const addPage = (title: string, contentMd: string) => {
    const page = core.createPage({ title, contentMd });
    const name = title.toLowerCase().replaceAll(" ", "-");
    return {
      id: page.id,
      note: join("Spaces", "personal", "Pages", `${name}-${page.id.slice(0, 8)}.md`),
    };
  };
  const textOf = (id: string) => core.getPage(id)?.contentMd;

  const inFolder = (path: string) => join(folder, path);
  const read = (path: string) => readFileSync(inFolder(path), "utf8");
  const write = (path: string, content: string) => {
    mkdirSync(dirname(inFolder(path)), { recursive: true });
    writeFileSync(inFolder(path), content);
  };
  const change = (note: string, from: string, to: string) => {
    expect(read(note)).toContain(from);
    write(note, read(note).replace(from, to));
  };
  /** Windows writes paths with "\". */
  const withSlashes = (path: string) => path.replaceAll("\\", "/");
  const allFiles = () =>
    readdirSync(folder, { recursive: true, encoding: "utf8" })
      .map(withSlashes)
      .filter((path) => /\.[a-z]+$/.test(path) && !/\.(?:md|json)$/.test(path))
      .sort();

  it("puts them beside the texts, where other programs find them", () => {
    const shot = add("Screenshot 1.png");
    const offer = add("Büro (final).pdf");
    const { note } = addPage("Plan", `![Shot](${shot})\n\nSee [the offer](${offer} "Offer").`);
    const { space } = core.createSpace({ name: "House", template: "project" });
    const item = core.createItem({
      title: "Paint",
      spaceId: space.id,
      description: `![](${shot})`,
    });

    expect(exportVaultMirror(core, folder).filesCopied).toBe(2);
    expect(read(note)).toContain(`![Shot](../../../Files/Screenshot-1-${mark(shot)}.png)`);
    expect(read(note)).toContain(
      `[the offer](../../../Files/Büro-final-${mark(offer)}.pdf "Offer")`,
    );
    expect(read(join("Spaces", "house", "Items", `paint-${item.id.slice(0, 8)}.md`))).toContain(
      `![](../../../Files/Screenshot-1-${mark(shot)}.png)`,
    );
    expect(read(`Files/Screenshot-1-${mark(shot)}.png`)).toBe("the content of Screenshot 1.png");
    expect(exportVaultMirror(core, folder).filesCopied).toBe(0);
  });

  it("keeps the address of a file that B4Work doesn't have", () => {
    const missing = `/files/${"0123456789abcdef".repeat(2)}/gone.png`;
    const { id, note } = addPage("Old", `![](${missing})`);
    exportVaultMirror(core, folder);
    expect(read(note)).toContain(`![](${missing})`);
    change(note, "![]", "Look: ![]");
    importVaultMirror(core, folder);
    expect(textOf(id)).toBe(`Look: ![](${missing})`);
  });

  it("gives texts back their addresses, exactly as they were", () => {
    const shot = add("shot.png", "same");
    const again = add("other name.png", "same");
    const written = shot.replace("shot", "sh%6Ft");
    const html = `<img src="${written}" width="200">`;
    const reference = `See [1].\n\n[1]: ${add("list.csv")}`;
    const first = addPage("First", `![A](${written})\n\n${html}\n\n${reference}`);
    const second = addPage("Second", `![B](${again})`);
    exportVaultMirror(core, folder);
    expect(allFiles()).toHaveLength(2);

    const before = textOf(first.id);
    change(first.note, "![A]", "New words\n\n![A]");
    change(second.note, "![B]", "New words\n\n![B]");
    expect(importVaultMirror(core, folder)).toMatchObject({ pagesUpdated: 2, filesAdded: 0 });
    expect(textOf(first.id)).toBe(`New words\n\n${before}`);
    expect(textOf(second.id)).toBe(`New words\n\n![B](${again})`);
    // What was brought in counts as written, so nothing is left to do
    expect(importVaultMirror(core, folder)).toMatchObject({ unchanged: 2, conflicts: [] });
  });

  it("brings in pictures and files that were added there, and leaves them in their place", () => {
    const { id, note } = addPage("Trip", "Photos");
    exportVaultMirror(core, folder);
    write("Pasted image 20261224.png", "a beach");
    write("Spaces/personal/Pages/map (1).png", "a map");
    write("Documents/tickets.pdf", "tickets");
    change(
      note,
      "Photos",
      [
        "![[Pasted image 20261224.png|300]] and ![[pasted image 20261224.png|The *beach*]]",
        "![Map](<map (1).png>) and ![Map](map%20(1).png)",
        "[[tickets.pdf]], [[Documents/tickets.pdf#page=2|two tickets]] and [[Packing list]]",
      ].join("\n\n"),
    );

    const result = importVaultMirror(core, folder);
    expect(result).toMatchObject({ pagesUpdated: 1, filesAdded: 3, conflicts: [] });
    expect(result.warnings).toBeUndefined();
    const text = textOf(id) ?? "";
    const [beach, map, tickets] = [
      /!\[Pasted image 20261224\]\((.+?)\) and !\[The \\\*beach\\\*\]\(\1\)/,
      /!\[Map\]\(<(.+?)>\) and !\[Map\]\(\1\)/,
      /\[tickets\.pdf\]\((.+?)\), \[two tickets\]\(\1\) and \[\[Packing list\]\]/,
    ].map((pattern) => pattern.exec(text)?.[1] ?? "");
    expect(stored(beach ?? "")).toBe("a beach");
    expect(stored(map ?? "")).toBe("a map");
    expect(stored(tickets ?? "")).toBe("tickets");
    expect(beach).toMatch(/\/Pasted-image-20261224\.png$/);

    expect(read(note)).toContain(
      "![Pasted image 20261224](../../../Pasted%20image%2020261224.png)",
    );
    expect(read(note)).toContain("![Map](map%20%281%29.png)");
    expect(exportVaultMirror(core, folder).filesCopied).toBe(0);
    expect(allFiles()).toEqual([
      "Documents/tickets.pdf",
      "Pasted image 20261224.png",
      "Spaces/personal/Pages/map (1).png",
    ]);
  });

  it("brings in the pictures of new pages", () => {
    exportVaultMirror(core, folder);
    write("Pages/New.md", "# New\n\n![](images/new.png)");
    write("Pages/images/new.png", "a new picture");
    const result = importVaultMirror(core, folder, { importNewPages: true });
    expect(result).toMatchObject({ pagesCreated: 1, filesAdded: 1 });
    const page = core.listPages({ q: "New" })[0];
    expect(page?.contentMd).toMatch(/!\[\]\(\/files\/[0-9a-f]{32}\/new\.png\)$/);
  });

  it("notices when a picture was changed there, also when its text wasn't", () => {
    const shot = add("shot.png");
    const { id, note } = addPage("Bug", `![Shot](${shot})`);
    const other = addPage("Other", "No picture");
    exportVaultMirror(core, folder);
    const copy = `Files/shot-${mark(shot)}.png`;
    write(copy, "with a red arrow");

    // Writing leaves alone what someone changed
    exportVaultMirror(core, folder);
    expect(read(copy)).toBe("with a red arrow");

    const result = importVaultMirror(core, folder);
    expect(result).toMatchObject({ pagesUpdated: 1, unchanged: 1, filesAdded: 1 });
    const now = /\((.+)\)/.exec(textOf(id) ?? "")?.[1] ?? "";
    expect(now).toMatch(/\/shot\.png$/);
    expect(stored(now)).toBe("with a red arrow");
    expect(stored(shot)).toBe("the content of shot.png");
    expect(textOf(other.id)).toBe("No picture");
    expect(read(note)).toContain(`![Shot](../../../${copy})`);

    // The old picture gets another place when a text needs it again
    if (!result.batchId) throw new Error("Expected a batch");
    core.undoBatch(result.batchId);
    exportVaultMirror(core, folder);
    expect(read(copy)).toBe("with a red arrow");
    expect(read(note)).toContain(
      `![Shot](../../../Files/shot-${shot.split("/")[2]?.slice(0, 16)}.png)`,
    );
  });

  it("can bring back the picture that was changed there", () => {
    const shot = add("shot.png");
    const { note } = addPage("Bug", `![Shot](${shot})`);
    exportVaultMirror(core, folder);
    const copy = `Files/shot-${mark(shot)}.png`;
    write(copy, "with a red arrow");
    exportVaultMirror(core, folder, { overwriteDirty: true, onlyFiles: [note] });
    expect(read(copy)).toBe("the content of shot.png");
    expect(importVaultMirror(core, folder)).toMatchObject({ pagesUpdated: 0, unchanged: 1 });
  });

  it("finds its way without its notes about the folder, and without a copy", () => {
    const shot = add("shot.png");
    const { id, note } = addPage("Plan", `![Shot](${shot})`);
    exportVaultMirror(core, folder);
    rmSync(inFolder(".b4work-mirror.json"));
    change(note, "![Shot]", "One. ![Shot]");
    importVaultMirror(core, folder);
    expect(textOf(id)).toBe(`One. ![Shot](${shot})`);

    const copy = `Files/shot-${mark(shot)}.png`;
    rmSync(inFolder(copy));
    change(note, "One.", "Two.");
    importVaultMirror(core, folder);
    expect(textOf(id)).toBe(`Two. ![Shot](${shot})`);
    expect(read(copy)).toBe("the content of shot.png");
  });

  it("doesn't take a Markdown file for a text that only belongs to one", () => {
    const { id, note } = addPage("Plan", "Text");
    exportVaultMirror(core, folder);
    const file = add("old plan.md", read(note).replace("Text", "Old text"));
    core.updatePage(id, { contentMd: `[Old plan](${file})` });
    exportVaultMirror(core, folder);
    expect(existsSync(inFolder(`Files/old-plan-${mark(file)}.md`))).toBe(true);
    const result = importVaultMirror(core, folder, { force: true, importNewPages: true });
    expect(result).toMatchObject({ pagesUpdated: 0, pagesCreated: 0, conflicts: [], skipped: 1 });
    expect(textOf(id)).toBe(`[Old plan](${file})`);
  });

  it("never reads anything outside of the folder, hidden, or behind a link", () => {
    writeFileSync(join(dir, "secret.png"), "secret");
    const { id, note } = addPage("Trick", "Text");
    exportVaultMirror(core, folder);
    write(".hidden/secret.png", "secret");
    if (process.platform !== "win32") symlinkSync(join(dir, "secret.png"), inFolder("link.png"));
    const text = [
      "![](../../../../secret.png)",
      `![](${dir}/secret.png)`,
      "![](../../../.hidden/secret.png)",
      "![](../../../link.png)",
      "![[link.png]]",
      "![[secret.png]]",
      "![](https://example.com/secret.png)",
      "[note](../../../B4WORK_INDEX.md)",
    ].join("\n\n");
    change(note, "Text", text);
    expect(importVaultMirror(core, folder)).toMatchObject({ pagesUpdated: 1, filesAdded: 0 });
    expect(textOf(id)).toBe(text);
  });

  it("says when a file is too large", () => {
    const { id, note } = addPage("Film", "Text");
    exportVaultMirror(core, folder);
    write("Spaces/personal/Pages/film.mov", "film");
    truncateSync(inFolder("Spaces/personal/Pages/film.mov"), MAX_FILE_BYTES + 1);
    change(note, "Text", "[Film](film.mov)");
    const result = importVaultMirror(core, folder);
    expect(result).toMatchObject({ pagesUpdated: 1, filesAdded: 0 });
    expect(result.warnings).toEqual([
      `${withSlashes(note)}: “film.mov” is empty or larger than 50 MB, so it was left out.`,
    ]);
    expect(textOf(id)).toBe("[Film](film.mov)");
  });

  it("can say first what would happen", () => {
    const shot = add("shot.png");
    const { id, note } = addPage("Plan", `![Shot](${shot})`);
    expect(exportVaultMirror(core, folder, { dryRun: true }).filesCopied).toBe(1);
    expect(existsSync(folder)).toBe(false);

    exportVaultMirror(core, folder);
    write("Spaces/personal/Pages/new.png", "a new picture");
    change(note, "![Shot]", "![New](new.png) ![Shot]");
    const before = readdirSync(core.filesDir ?? "");
    expect(importVaultMirror(core, folder, { dryRun: true })).toMatchObject({
      pagesUpdated: 1,
      filesAdded: 1,
    });
    expect(readdirSync(core.filesDir ?? "")).toEqual(before);
    expect(textOf(id)).toBe(`![Shot](${shot})`);
  });

  it("rejects backslash and hidden dotfile paths on all platforms", () => {
    expect(isSafeVaultRelPath("Files/shot-12345678.png")).toBe(true);
    expect(isSafeVaultRelPath("Pages/map (1).png")).toBe(true);
    for (const unsafe of [
      "",
      ".git/config",
      ".git\\config",
      "sub\\.env",
      "Pages\\sub\\.env",
      "Pages\\image.png",
      "..\\secret.png",
      "../secret.png",
      "Pages/.hidden/a.png",
      "Pages//a.png",
      "Pages/null\0.png",
    ]) {
      expect(isSafeVaultRelPath(unsafe), `expected unsafe path: ${unsafe}`).toBe(false);
    }

    const { id, note } = addPage("Backslash", "Text");
    exportVaultMirror(core, folder);
    write(".git/config", "[core]\n\trepositoryformatversion = 0");
    write("Pages/sub/.env", "SECRET=1");
    write("sub/.env", "SECRET=2");
    const refs = [
      "[a](.git\\config)",
      "[b](sub\\.env)",
      "[c](sub%5C.env)",
      "[d](../.git%5Cconfig)",
      "![[sub\\.env]]",
      "![[.git\\config]]",
    ].join("\n\n");
    change(note, "Text", refs);
    expect(importVaultMirror(core, folder)).toMatchObject({ pagesUpdated: 1, filesAdded: 0 });
    expect(textOf(id)).toBe(refs);
  });

  it("uses O_NOFOLLOW + fstatSync in readVaultFileBytesSafe and blocks symlink-swap TOCTOU, FIFOs, and oversized files", () => {
    exportVaultMirror(core, folder);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
    mkdirSync(inFolder("Pages"), { recursive: true });
    writeFileSync(inFolder("Pages/pic.png"), pngBytes);

    // Regular binary file with NUL bytes reads cleanly
    const read = readVaultFileBytesSafe(folder, "Pages/pic.png");
    expect(read.content.equals(pngBytes)).toBe(true);
    expect(read.size).toBe(pngBytes.length);

    // Rejects backslash/dotfile/oversized/directory paths
    expect(() => readVaultFileBytesSafe(folder, "sub\\.env")).toThrow(B4WorkError);
    expect(() => readVaultFileBytesSafe(folder, ".git/config")).toThrow(B4WorkError);
    expect(() => readVaultFileBytesSafe(folder, "Pages")).toThrow(/not a regular file/);
    expect(() => readVaultFileBytesSafe(folder, "Pages/pic.png", 4)).toThrow(/exceeds/);

    if (process.platform !== "win32") {
      // Rejects live symlink, dangling symlink, and symlinked parent
      writeFileSync(join(dir, "outside-secret.png"), "top-secret");
      symlinkSync(join(dir, "outside-secret.png"), inFolder("Pages/link.png"));
      symlinkSync(join(dir, "missing-secret.png"), inFolder("Pages/dangling.png"));
      symlinkSync(dir, inFolder("linked-dir"));
      expect(() => readVaultFileBytesSafe(folder, "Pages/link.png")).toThrow(/symbolic link/);
      expect(() => readVaultFileBytesSafe(folder, "Pages/dangling.png")).toThrow(/symbolic link/);
      expect(() => readVaultFileBytesSafe(folder, "linked-dir/outside-secret.png")).toThrow(
        /symbolic link/,
      );

      // Rejects POSIX FIFO without hanging (O_NONBLOCK + fstatSync().isFile())
      const fifoPath = inFolder("Pages/pipe.png");
      execFileSync("mkfifo", [fifoPath]);
      expect(() => readVaultFileBytesSafe(folder, "Pages/pipe.png")).toThrow(/not a regular file/);

      // Symlink-swap TOCTOU between fromFolder (#look) and keepFilesOf: refused via O_NOFOLLOW!
      const files = new FolderFiles(core, folder, { known: {}, dryRun: false });
      const converted = files.fromFolder("![Pic](pic.png)", "Pages/note.md", "");
      expect(converted).toMatch(/^!\[Pic\]\(\/files\/[0-9a-f]{32}\/pic\.png\)$/);
      unlinkSync(inFolder("Pages/pic.png"));
      symlinkSync(join(dir, "outside-secret.png"), inFolder("Pages/pic.png"));
      expect(() => files.keepFilesOf(converted)).toThrow(/symbolic link/);
    }
  });
});
