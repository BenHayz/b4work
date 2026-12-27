import { readFile, realpath, stat } from "node:fs/promises";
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

function readText(content: Uint8Array): string | null {
  if (content.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    return null;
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
  async run({ path }, { api, findWorkFolders }) {
    if (!isAbsolute(path)) throw new Error("Give the whole path, from the root folder on.");
    const realPath = await realpath(path).catch(() => null);
    const found = realPath === null ? null : await stat(realPath);
    if (!realPath || !found?.isFile()) throw new Error(`There is no file at ${path}.`);
    const folders = await findWorkFolders();
    if (!folders.some((folder) => isInside(realPath, folder))) {
      throw new Error(
        `You can add files from ${folders.join(", ")}. If the user wants this one in B4Work, copy it there first.`,
      );
    }
    if (found.size > MAX_FILE_BYTES) throw tooLarge(basename(path));
    const file = await api.addFile(basename(path), await readFile(realPath));
    return { markdown: fileMarkdown(file) };
  },
});
