import { constants as fsConstants } from "node:fs";
import { type FileHandle, open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { cleanText, fileMarkdown, MAX_FILE_BYTES, readFileAddress } from "@b4work/contracts";
import { findFile, tooLarge } from "@b4work/core";
import { readPicture } from "./pictures.ts";
import { defineTool, name, PictureAnswer } from "./tool.ts";
import { isInside } from "./workFolders.ts";

/** More would fill an agent's memory with what it rarely needs as a whole. */
const MAX_TEXT_LENGTH = 20_000;

/** The most that AI services take. With a larger picture, some of them can't go on with a chat. */
const MAX_PICTURE_BYTES = 3.75 * 1024 * 1024;
const MAX_PICTURE_SIDE = 8000;
const READ_CHUNK_BYTES = 64 * 1024;

function readText(content: Uint8Array): string | null {
  if (content.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    return null;
  }
}

/**
 * Opens a resolved regular file with `O_RDONLY | O_NOFOLLOW` (+ `O_NONBLOCK` on POSIX so FIFOs
 * cannot hang), verifies `fstat()` on the opened descriptor (`isFile()` and `size <= maxBytes`),
 * and reads strictly from that descriptor with a hard byte cap so symlink swaps or growing files
 * have zero TOCTOU window.
 */
export async function readRegularFileNoFollow(
  filePath: string,
  displayPath: string,
  maxBytes = MAX_FILE_BYTES,
): Promise<Buffer> {
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let handle: FileHandle;
  try {
    handle = await open(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
      throw new Error(`There is no file at ${displayPath}.`);
    }
    if (code === "ELOOP") {
      throw new Error(`Refusing to follow symbolic link at ${displayPath}.`);
    }
    if (code === "EPERM" || code === "EACCES") {
      if (process.platform === "win32") {
        const info = await stat(filePath).catch(() => null);
        if (info && !info.isFile()) {
          throw new Error(`There is no file at ${displayPath}.`);
        }
      }
      throw new Error(`Can't read the file at ${displayPath}.`);
    }
    throw err;
  }

  try {
    const info = await handle.stat().catch(() => null);
    if (!info?.isFile()) {
      throw new Error(`There is no file at ${displayPath}.`);
    }
    if (info.size > maxBytes) {
      throw tooLarge(basename(displayPath));
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw tooLarge(basename(displayPath));
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

export const getFile = defineTool({
  name: "b4work_get_file",
  title: "Look at a file",
  about: "Shows a picture or reads a text file from a description, a comment or a page.",
  effect: "reads",
  input: { address: name().describe("As in the text, such as /files/3fa9.../plan.png") },
  async run({ address }, { api, filesDir }) {
    const file = readFileAddress(address);
    if (!file)
      throw new Error("This isn't the address of a file. Take the whole one from the text.");
    const content = await api.getFile(address);
    const facts = { name: file.name, sizeBytes: content.length };
    // For agents that can open files themselves
    const path = findFile(filesDir, address);

    const picture = readPicture(content);
    if (picture) {
      const { type, width, height } = picture;
      const isTooLarge =
        content.length > MAX_PICTURE_BYTES || Math.max(width, height) > MAX_PICTURE_SIDE;
      if (isTooLarge) return { ...facts, width, height, note: "Too large to show here", path };
      return new PictureAnswer({ ...facts, width, height }, type, content);
    }
    const rawText = readText(content);
    if (rawText === null) return { ...facts, note: "Neither a picture nor a text", path };
    const text = cleanText(rawText);
    if (text.length <= MAX_TEXT_LENGTH) return { ...facts, text };
    return { ...facts, text: text.slice(0, MAX_TEXT_LENGTH), note: "There is more", path };
  },
});

export const addFile = defineTool({
  name: "b4work_add_file",
  title: "Add a file",
  about:
    "Adds a picture or another file, such as a screenshot of your result. The answer is Markdown that shows it in a description, a comment or a page.",
  effect: "adds",
  input: { path: name().describe("Absolute path. In the folder you work in, or a temporary one") },
  async run({ path }, { api, findWorkFolders, isDeniedPath }) {
    if (!isAbsolute(path)) throw new Error("Give the whole path, from the root folder on.");
    if (await isDeniedPath(path)) {
      throw new Error("That file is in a protected folder and can't be added to B4Work.");
    }
    const realPath = await realpath(path).catch(() => null);
    if (!realPath) throw new Error(`There is no file at ${path}.`);
    if (await isDeniedPath(realPath)) {
      throw new Error("That file is in a protected folder and can't be added to B4Work.");
    }
    const folders = await findWorkFolders();
    if (!folders.some((folder) => isInside(realPath, folder))) {
      if (folders.length === 0) {
        throw new Error("No allowed work folders are available to add files from.");
      }
      throw new Error(
        `You can add files from ${folders.join(", ")}. If the user wants this one in B4Work, copy it there first.`,
      );
    }
    const content = await readRegularFileNoFollow(realPath, path, MAX_FILE_BYTES);
    const file = await api.addFile(basename(path), content);
    return { markdown: fileMarkdown(file) };
  },
});
