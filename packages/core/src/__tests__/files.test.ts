import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_FILE_BYTES } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { addFile, copyNewFiles, findFile } from "../files.ts";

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
});
