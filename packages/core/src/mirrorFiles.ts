import { randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { fileEnding, fileMarkdown, MAX_FILE_BYTES, readFileAddress } from "@b4work/contracts";
import { z } from "zod";
import type { B4WorkCore } from "./b4work.ts";
import { B4WorkError, isB4WorkError } from "./errors.ts";
import { addFile, addressFor, findFile, idOf } from "./files.ts";
import {
  assertInsideRoot,
  assertNoSymlinkSegments,
  translateFolderFsError,
  wrapFolderFsError,
} from "./mirrorPaths.ts";

/*
 * Pictures and other files in the Markdown folder. Where a text in B4Work says
 * "/files/3fa9…/offer.pdf", its Markdown file says "../Files/offer-3fa9c2e1.pdf", so that other
 * programs find the file too. All paths in here start at the folder and have "/" between their parts.
 */

export const COPIES = "Files";

/** Enough for any folder, and keeps a wrong one, such as a whole disk, from taking forever. */
const MAX_FILES_LOOKED_AT = 20_000;

/** What a link, a picture or a bit of HTML points to. */
const TARGET_RE =
  /(?<=\]\(<|\]:[ \t]{0,3}<)[^<>\n]+(?=>)|(?<=\]\(|\]:[ \t]{0,3})(?:[^\s<>()]|\([^\s<>()]*\))+|(?<=\b(?:src|href)=")[^"\n]+/g;

/** How Obsidian shows or links a file, such as "![[Pasted image.png|300]]". */
const WIKI_FILE_RE =
  /(!?)\[\[([^[\]|#\n]+?\.[a-z0-9]{1,10})(?:#[^[\]|\n]*)?(?:\\?\|([^[\]\n]*))?\]\]/gi;

/** The end of the name of a copy, such as "-3fa9c2e1.pdf". */
const COPY_SUFFIX_RE = /-([0-9a-f]{8,32})(\.[a-z0-9]{1,10})?$/i;

const FolderFileSchema = z.object({
  /** The part of its address that comes from the content */
  id: z.string().regex(/^[0-9a-f]{32}$/),
  size: z.number(),
  mtimeMs: z.number(),
});
/** A file in the folder, as it was when B4Work last wrote or read it. */
type FolderFile = z.infer<typeof FolderFileSchema>;

/** By path */
export const FolderFilesSchema = z.record(z.string(), FolderFileSchema);
export type KnownFolderFiles = z.infer<typeof FolderFilesSchema>;

/** Reject backslashes, NUL bytes, empty segments, and hidden/dotfile segments on all platforms. */
export function isSafeVaultRelPath(path: string): boolean {
  if (!path || path.includes("\\") || path.includes("\0")) return false;
  return !path.split(/[/\\]/).some((part) => !part || part.startsWith("."));
}

/**
 * Symlink-proof, size-capped binary read using `O_RDONLY | O_NOFOLLOW` (+ `O_NONBLOCK` on POSIX)
 * and `fstatSync(fd)` on the open descriptor to prevent symlink-swap TOCTOU and FIFO hangs.
 */
export function readVaultFileBytesSafe(
  root: string,
  relPath: string,
  maxBytes = MAX_FILE_BYTES,
): { content: Buffer; size: number; mtimeMs: number } {
  if (!isSafeVaultRelPath(relPath)) {
    throw new B4WorkError("VALIDATION", `Refusing unsafe vault file path: ${relPath}`);
  }
  const checked = assertInsideRoot(root, join(root, relPath));
  assertNoSymlinkSegments(root, checked);
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(checked, flags);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") {
      throw new B4WorkError(
        "VALIDATION",
        `Refusing to follow symbolic link inside vault: ${relative(root, checked)}`,
      );
    }
    throw translateFolderFsError(err, root, "read");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new B4WorkError(
        "VALIDATION",
        `Mirror entry is not a regular file: ${relative(root, checked)}`,
      );
    }
    if (st.size > maxBytes) {
      throw new B4WorkError(
        "VALIDATION",
        `Mirror file exceeds ${Math.round(maxBytes / 1024)} KiB limit: ${relative(root, checked)}`,
      );
    }
    const content = readFileSync(fd);
    if (content.length > maxBytes) {
      throw new B4WorkError(
        "VALIDATION",
        `Mirror file exceeds ${Math.round(maxBytes / 1024)} KiB limit: ${relative(root, checked)}`,
      );
    }
    return { content, size: st.size, mtimeMs: st.mtimeMs };
  } catch (err) {
    if (isB4WorkError(err)) throw err;
    throw translateFolderFsError(err, root, "read");
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
  }
}

export class FolderFiles {
  /** What was copied to the folder. */
  readonly copied = new Set<string>();
  /** What came from the folder into B4Work. */
  readonly added = new Set<string>();
  readonly warnings = new Set<string>();

  readonly #core: B4WorkCore;
  readonly #root: string;
  readonly #dryRun: boolean;
  /** By path, also those that are gone by now */
  readonly #known: Map<string, FolderFile>;
  readonly #pathById = new Map<string, string>();
  /** How the files are now, by path */
  readonly #current = new Map<string, FolderFile | null>();
  /** Where an address in a text from the folder comes from */
  readonly #pathByAddress = new Map<string, string>();
  #pathByName: Map<string, string> | null = null;
  #changed: Set<string> | null = null;

  constructor(
    core: B4WorkCore,
    root: string,
    options: { known: KnownFolderFiles; dryRun: boolean },
  ) {
    this.#core = core;
    this.#root = root;
    this.#dryRun = options.dryRun;
    this.#known = new Map(Object.entries(options.known));
    for (const [path, { id }] of this.#known) if (this.#find(path)) this.#pathById.set(id, path);
  }

  /** What to remember about the folder until the next time. */
  toManifest(): KnownFolderFiles {
    return Object.fromEntries([...this.#known].filter(([path]) => this.#find(path)));
  }

  /** Whether a Markdown file is one that belongs to a text, and not a text itself. */
  isCopy(path: string): boolean {
    return this.#known.has(path);
  }

  /** The text for a Markdown file: with paths in the folder instead of addresses. */
  toFolder(text: string, note: string): string {
    if (!text.includes("/files/")) return text;
    return text.replace(TARGET_RE, (target) => {
      const path = this.#pathOf(target);
      return path ? toTarget(posix.relative(posix.dirname(note), path)) : target;
    });
  }

  /** Copies the files of a text that the folder doesn't have yet. */
  copyFilesOf(text: string, options: { overwrite?: boolean } = {}): void {
    for (const { address, id } of filesIn(text)) {
      const path = this.#pathOf(address);
      const source = findFile(this.#core.filesDir, address);
      if (!path || !source || this.copied.has(path)) continue;
      // What someone changed in the folder stays, unless they want it back the way it was
      if (this.#find(path) && !(options.overwrite && this.#look(path)?.id !== id)) continue;
      this.copied.add(path);
      if (!this.#dryRun) this.#copy(source, path, id);
    }
  }

  /** The text for B4Work: with addresses instead of paths. `before` is the text it has now. */
  fromFolder(text: string, note: string, before: string): string {
    const addresses = new Map(filesIn(before).map(({ id, address }) => [id, address]));
    return text
      .replace(WIKI_FILE_RE, (whole: string, shows: string, target: string, words?: string) => {
        const address = this.#addressOf(target.trim(), note, addresses);
        if (!address) return whole;
        // A number is how wide Obsidian shows the picture
        const isWidth = /^\s*(?:\d+(?:x\d+)?)?\s*$/.test(words ?? "");
        const name = isWidth ? posix.basename(target.trim()) : (words ?? "").trim();
        const markdown = fileMarkdown({ address, name });
        return shows ? markdown : markdown.replace(/^!/, "");
      })
      .replace(TARGET_RE, (target) => this.#addressOf(decode(target), note, addresses) ?? target);
  }

  /** Puts the files of a text that came from the folder into B4Work. */
  keepFilesOf(text: string): void {
    for (const { address, id, name } of filesIn(text)) {
      const path = this.#pathByAddress.get(address);
      const file = path && this.#look(path);
      if (!path || !file) continue;
      if (!findFile(this.#core.filesDir, address)) {
        this.added.add(address);
        if (this.#dryRun) continue;
        const { content } = readVaultFileBytesSafe(this.#root, path);
        if (content.length === 0 || idOf(content) !== id) {
          throw new B4WorkError("VALIDATION", `Mirror attachment changed while reading: ${path}`);
        }
        addFile(this.#core, { name, content });
      }
      const last = this.#known.get(path);
      if (last && this.#pathById.get(last.id) === path) this.#pathById.delete(last.id);
      if (!this.#pathById.has(id)) this.#pathById.set(id, path);
      this.#known.set(path, file);
    }
  }

  /** Whether a file of a text was changed in the folder, such as a picture that was drawn on. */
  hasChangedFile(text: string, note: string): boolean {
    this.#changed ??= new Set(
      [...this.#known]
        .filter(([path, { id }]) => (this.#look(path)?.id ?? id) !== id)
        .map(([path]) => path),
    );
    if (this.#changed.size === 0) return false;
    return Array.from(text.matchAll(TARGET_RE), ([target]) => decode(target)).some((target) =>
      this.#pathsOf(target, note).some((path) => this.#changed?.has(path)),
    );
  }

  /** Where the file with an address is in the folder, or will be. */
  #pathOf(address: string): string | null {
    const file = readFileAddress(address);
    if (!file) return null;
    const known = this.#pathById.get(file.id);
    if (known) return known;
    if (!findFile(this.#core.filesDir, address)) return null;
    // Without folders and signs that would lead somewhere else
    const name = posix.basename(addressFor(file.id, file.name));
    const words = name.slice(0, name.length - fileEnding(name).length);
    for (const letters of [8, 16, 32]) {
      const path = `${COPIES}/${words}-${file.id.slice(0, letters)}${fileEnding(name)}`;
      // Taken by a picture that was changed there and is another one now
      if (this.#find(path) && this.#look(path)?.id !== file.id) continue;
      this.#pathById.set(file.id, path);
      const current = this.#find(path) && this.#look(path);
      if (current) this.#known.set(path, current);
      return path;
    }
    return null;
  }

  /**
   * The address of the file that a text in the folder points to, or null for anything else.
   * `addresses` has those of the text so far, and gets the new ones.
   */
  #addressOf(target: string, note: string, addresses: Map<string, string>): string | null {
    const paths = this.#pathsOf(target, note);
    const path = paths.find((one) => this.#find(one));
    if (!path) {
      // Someone deleted the copy, and B4Work still has the file
      const id = paths.map((one) => this.#known.get(one)?.id).find(Boolean);
      const start = id ?? COPY_SUFFIX_RE.exec(target)?.[1]?.toLowerCase();
      if (!start) return null;
      return [...addresses].find(([one]) => one.startsWith(start))?.[1] ?? null;
    }
    const file = this.#look(path);
    if (!file) {
      const name = posix.basename(path);
      const limit = `${MAX_FILE_BYTES / (1024 * 1024)} MB`;
      this.warnings.add(`${note}: “${name}” is empty or larger than ${limit}, so it was left out.`);
      return null;
    }
    const address = addresses.get(file.id) ?? addressFor(file.id, this.#nameOf(path, file.id));
    addresses.set(file.id, address);
    if (!this.#pathByAddress.has(address)) this.#pathByAddress.set(address, path);
    return address;
  }

  /** The places where a file can be that a text points to. */
  #pathsOf(target: string, note: string): string[] {
    if (
      /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(target) ||
      readFileAddress(target) ||
      target.includes("\\") ||
      target.includes("\0")
    ) {
      return [];
    }
    const nearby = [posix.join(posix.dirname(note), target), posix.join(".", target)];
    // Obsidian often writes only the name, wherever the file is
    const somewhere = this.#findByName(posix.basename(target));
    return [...nearby, ...(somewhere ? [somewhere] : [])]
      .map((path) => path.replace(/^\//, ""))
      .filter(
        (path) =>
          !path.includes("\\") && (fileEnding(path) !== ".md" || path.startsWith(`${COPIES}/`)),
      );
  }

  #findByName(name: string): string | null {
    if (!this.#pathByName) {
      this.#pathByName = new Map();
      const folders = ["."];
      let seen = 0;
      for (const folder of folders) {
        const entries = wrapFolderFsError(this.#root, "read", () =>
          readdirSync(join(this.#root, folder), { withFileTypes: true }),
        );
        for (const entry of entries) {
          if (entry.name.startsWith(".") || entry.name.includes("\\")) continue;
          seen += 1;
          if (seen > MAX_FILES_LOOKED_AT) break;
          const path = posix.join(folder, entry.name);
          if (entry.isDirectory()) folders.push(path);
          const key = toKey(entry.name);
          if (entry.isFile() && !this.#pathByName.has(key)) this.#pathByName.set(key, path);
        }
      }
    }
    return this.#pathByName.get(toKey(name)) ?? null;
  }

  /** What a file was called before its copy got a longer name. */
  #nameOf(path: string, id: string): string {
    const name = posix.basename(path);
    const [suffix, start, ending = ""] = COPY_SUFFIX_RE.exec(name) ?? [];
    if (!suffix || !start) return name;
    const ids = [id, this.#known.get(path)?.id];
    if (!ids.some((one) => one?.startsWith(start.toLowerCase()))) return name;
    return name.slice(0, -suffix.length) + ending;
  }

  /** A file in the folder. Hidden ones, links, backslashes, and what is outside of it don't count. */
  #find(path: string): { size: number; mtimeMs: number } | null {
    if (!isSafeVaultRelPath(path)) return null;
    try {
      const full = assertInsideRoot(this.#root, join(this.#root, path));
      assertNoSymlinkSegments(this.#root, full);
      const found = lstatSync(full, { throwIfNoEntry: false });
      return found?.isFile() ? { size: found.size, mtimeMs: found.mtimeMs } : null;
    } catch {
      return null;
    }
  }

  /** What is in a file now. Only reads those that look different than the last time. */
  #look(path: string): FolderFile | null {
    let current = this.#current.get(path);
    if (current === undefined) {
      const found = this.#find(path);
      const known = this.#known.get(path);
      if (!found || found.size === 0 || found.size > MAX_FILE_BYTES) current = null;
      else if (known?.size === found.size && known.mtimeMs === found.mtimeMs) current = known;
      else {
        const { content, size, mtimeMs } = readVaultFileBytesSafe(this.#root, path);
        current = size === 0 || size > MAX_FILE_BYTES ? null : { id: idOf(content), size, mtimeMs };
      }
      this.#current.set(path, current);
    }
    return current;
  }

  /** Copies a file so that nobody finds half of it. */
  #copy(source: string, path: string, id: string): void {
    const full = assertInsideRoot(this.#root, join(this.#root, path));
    assertNoSymlinkSegments(this.#root, full);
    wrapFolderFsError(this.#root, "write", () => {
      mkdirSync(dirname(full), { recursive: true });
      assertNoSymlinkSegments(this.#root, full);
      const part = join(dirname(full), `.b4work-tmp-${randomUUID()}`);
      try {
        copyFileSync(source, part, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
        const targetStat = lstatSync(full, { throwIfNoEntry: false });
        if (targetStat?.isSymbolicLink()) {
          throw new B4WorkError("VALIDATION", `Target path is a symbolic link: ${path}`);
        }
        renameSync(part, full);
      } finally {
        try {
          rmSync(part, { force: true });
        } catch {
          // Ignore cleanup errors on read-only/disconnected folders
        }
      }
    });
    const written = this.#find(path);
    if (written) this.#known.set(path, { id, ...written });
    this.#current.delete(path);
  }
}

/** The files that a text points to. */
function filesIn(text: string): Array<{ address: string; id: string; name: string }> {
  if (!text.includes("/files/")) return [];
  return Array.from(text.matchAll(TARGET_RE), ([address]) => address).flatMap((address) => {
    const file = readFileAddress(address);
    return file ? [{ address, ...file }] : [];
  });
}

function toKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/** Signs that mean something in Markdown or in an address are written like "%20". */
function toTarget(path: string): string {
  return path.replace(/[^\p{L}\p{M}\p{N}/._-]/gu, (sign) =>
    Buffer.from(sign).toString("hex").toUpperCase().replace(/../g, "%$&"),
  );
}

function decode(target: string): string {
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}
