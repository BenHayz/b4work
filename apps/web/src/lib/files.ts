import {
  type AddedFile,
  isPicture,
  MAX_FILE_BYTES,
  readFileAddress,
  shownType,
} from "@b4work/contracts/files";
import { countOf } from "@b4work/contracts/words";
import { ApiError, api } from "./api.ts";
import { pushToast } from "./toast.tsx";

/** Whether something that is dragged has files in it. Which ones is a secret until the drop. */
export function hasFiles(data: DataTransfer | null): boolean {
  return Boolean(data?.types.includes("Files"));
}

/**
 * The files that someone pastes or drops. Office apps add a picture of the text that was copied, so
 * formatted text goes first.
 */
export function filesFrom(data: DataTransfer | null): File[] {
  if (!data?.files.length) return [];
  const html = new DOMParser().parseFromString(data.getData("text/html"), "text/html");
  return html.body.textContent?.trim() ? [] : [...data.files];
}

/** Opens the window in which people pick files. Without a choice, the list is empty. */
export function chooseFiles(options: { accept?: string } = {}): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.hidden = true;
    input.accept = options.accept ?? "";
    const finish = () => {
      input.remove();
      resolve([...(input.files ?? [])]);
    };
    input.addEventListener("change", finish);
    input.addEventListener("cancel", finish);
    // Some browsers only open it for an input that is on the page
    document.body.append(input);
    input.click();
  });
}

/** What the page says while files are on their way. */
export function addingLabel(files: readonly File[]): string {
  const [first, second] = files;
  return `Adding ${first && !second ? `“${first.name}”` : countOf(files.length, "file")}...`;
}

/** Adds files to B4Work, and says which ones did not work. Gives back the others. */
export async function addFiles(files: readonly File[]): Promise<AddedFile[]> {
  const added: AddedFile[] = [];
  for (const file of files) {
    try {
      added.push(await addFile(file));
    } catch (error) {
      const isClear = error instanceof FileProblem || error instanceof ApiError;
      const message = isClear ? error.message : `Could not add “${file.name}”.`;
      pushToast({ tone: "error", message });
    }
  }
  return added;
}

class FileProblem extends Error {}

async function addFile(file: File): Promise<AddedFile> {
  if (file.size > MAX_FILE_BYTES) {
    const limit = `${MAX_FILE_BYTES / (1024 * 1024)} MB`;
    throw new FileProblem(`“${file.name}” is too large. Files can have up to ${limit}.`);
  }
  try {
    await file.slice(0, 1).arrayBuffer();
  } catch {
    throw new FileProblem(`Could not read “${file.name}”. If it is a folder, make it a ZIP file.`);
  }
  // Browsers call every copied picture "image.png", which says nothing about it
  const isNameless = /^image\.[a-z]+$/i.test(file.name) && isPicture(file.name);
  const name = isNameless ? file.name.replace(/^image/i, "picture") : file.name;
  const { file: added } = await api.addFile(name, file);
  return isNameless ? { ...added, name: "" } : added;
}

/** What a link to a file needs, so that nobody loses the page they are on. */
export function fileLinkAttributes(address: string): { target?: string; download?: string } {
  if (!readFileAddress(address)) return {};
  return shownType(address) ? { target: "_blank" } : { download: "" };
}

/** Shows a file in another tab, or saves it when browsers cannot show it. */
export function openFile(address: string): void {
  const link = document.createElement("a");
  Object.assign(link, {
    href: address,
    rel: "noopener noreferrer",
    ...fileLinkAttributes(address),
  });
  link.click();
}

/** Strips ASCII control characters and trims surrounding whitespace from a URL string. */
export function scrubUrlControlChars(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) continue;
    out += raw[i] ?? "";
  }
  return out.trim();
}

/**
 * The host of an external `http(s)://` picture URL, or null for own `/files/...`, same-origin,
 * relative, malformed, or non-http(s) addresses.
 */
export function externalPictureSite(raw: string): string | null {
  const normalized = scrubUrlControlChars(raw);
  const slashNormalized = normalized.replace(/\\/g, "/");
  if (!normalized || slashNormalized.startsWith("//") || !/^https?:\/\//i.test(normalized)) {
    return null;
  }
  try {
    const url = new URL(normalized);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.host) return null;
    if (
      typeof window !== "undefined" &&
      window.location?.origin &&
      url.origin === window.location.origin
    ) {
      return null;
    }
    return url.host;
  } catch {
    return null;
  }
}

/** Whether an address may be loaded as a picture (own `/files/...` or an external `http(s)://` site). */
export function isAllowedPictureAddress(raw: string): boolean {
  const normalized = scrubUrlControlChars(raw);
  return readFileAddress(normalized) !== null || externalPictureSite(normalized) !== null;
}

/** What a text says in place of a picture that is not there. */
export function missingPicture(address: string, description: string): string {
  const problem = readFileAddress(address)
    ? "This picture isn't on this computer"
    : "Could not load this picture";
  return [problem, description].filter(Boolean).join(": ");
}

/**
 * Browsers open a file that someone drops beside a text, in place of the app. This stops them, and
 * gives back a function that allows it again.
 */
export function stopStrayFiles(): () => void {
  const stop = (event: DragEvent) => {
    const { target, dataTransfer } = event;
    const isTaken =
      event.defaultPrevented || (target instanceof HTMLInputElement && target.type === "file");
    if (isTaken || !dataTransfer || !hasFiles(dataTransfer)) return;
    event.preventDefault();
    dataTransfer.dropEffect = "none";
  };
  window.addEventListener("dragover", stop);
  window.addEventListener("drop", stop);
  return () => {
    window.removeEventListener("dragover", stop);
    window.removeEventListener("drop", stop);
  };
}
