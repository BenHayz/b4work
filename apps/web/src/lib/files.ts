import {
  type AddedFile,
  isPicture,
  MAX_FILE_BYTES,
  readFileAddress,
  shownType,
} from "@b4work/contracts/files";
import { countOf } from "@b4work/contracts/words";
import { ApiError, api } from "./api.ts";
import { defaultScreenshotDescription } from "./date.ts";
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
  // Browsers call every copied picture "image.png" (or leave its name empty), which says nothing
  // about it and leaves empty alt text that screen readers skip. Give it a clear timestamped label.
  const isNameless =
    (/^image\.[a-z]+$/i.test(file.name) && isPicture(file.name)) ||
    (file.name === "" && file.type.startsWith("image/"));
  const name = isNameless
    ? file.name
      ? file.name.replace(/^image/i, "picture")
      : `picture.${(file.type.split("/")[1] || "png").replace(/[^a-z0-9]/gi, "").toLowerCase() || "png"}`
    : file.name;
  const { file: added } = await api.addFile(name, file);
  return isNameless ? { ...added, name: defaultScreenshotDescription() } : added;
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

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets as [number, number, number, number];
}

function isPrivateOrLoopbackIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  return (
    a === 0 || // 0.0.0.0/8 ("this network")
    a === 127 || // 127.0.0.0/8 (loopback)
    a === 10 || // 10.0.0.0/8 (RFC 1918)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 (RFC 1918)
    (a === 192 && b === 168) || // 192.168.0.0/16 (RFC 1918)
    (a === 169 && b === 254) || // 169.254.0.0/16 (link-local / metadata)
    (a === 100 && b >= 64 && b <= 127) // 100.64.0.0/10 (CGNAT / shared)
  );
}

function parseIpv6Groups(raw: string): number[] | null {
  const bare =
    raw
      .replace(/^\[|\]$/g, "")
      .split("%")[0]
      ?.toLowerCase() ?? "";
  if (!bare.includes(":")) return null;
  let normalized = bare;
  const lastColon = bare.lastIndexOf(":");
  const tail = bare.slice(lastColon + 1);
  if (tail.includes(".")) {
    const ipv4 = parseIpv4Octets(tail);
    if (!ipv4) return null;
    const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    normalized = `${bare.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const out: number[] = [];
    for (const piece of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
      out.push(Number.parseInt(piece, 16));
    }
    return out;
  };
  const left = parsePart(halves[0] ?? "");
  const right = halves.length === 2 ? parsePart(halves[1] ?? "") : [];
  if (!left || !right) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateOrLoopbackIpv6(groups: readonly number[]): boolean {
  if (groups.length !== 8) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0) {
    if (g7 === 0 || g7 === 1) return true;
  }
  const isV4Mapped =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0);
  const isNat64 = g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (isV4Mapped || isNat64) {
    return isPrivateOrLoopbackIpv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }
  // Unique local fc00::/7 (fc00:: - fdff::)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10 (fe80:: - febf::) and deprecated site-local fec0::/10
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
  return false;
}

/**
 * Whether a URL hostname targets a loopback, link-local, RFC 1918 private, or local-network host
 * (e.g. `localhost`, `*.localhost`, `127.0.0.0/8`, `0.0.0.0`, `[::1]`, `[::ffff:127.0.0.1]`,
 * `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `fc00::/7`, `fe80::/10`,
 * `*.local`).
 */
export function isInternalOrPrivateHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  if (!lower) return true;
  const unbracketed = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  const bare = unbracketed.replace(/\.+$/, "");
  if (!bare) return true;
  if (
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare === "local" ||
    bare.endsWith(".local") ||
    bare === "localdomain" ||
    bare.endsWith(".localdomain")
  ) {
    return true;
  }
  const ipv4 = parseIpv4Octets(bare);
  if (ipv4) return isPrivateOrLoopbackIpv4(ipv4);
  if (bare.includes(":")) {
    const ipv6 = parseIpv6Groups(bare);
    return ipv6 ? isPrivateOrLoopbackIpv6(ipv6) : true;
  }
  return false;
}

/** Whether a parsed `http(s):` URL targets this app's origin or a loopback/LAN/private address. */
export function isInternalPictureUrl(url: URL): boolean {
  if (
    typeof window !== "undefined" &&
    window.location?.origin &&
    url.origin === window.location.origin
  ) {
    return true;
  }
  return isInternalOrPrivateHostname(url.hostname);
}

/**
 * Whether a link href is safe to create, parse, or render in the rich-text editor and Markdown
 * preview. Allows ONLY `https:`, `http:`, `mailto:`, `tel:`, non-empty `#heading` fragments, and
 * valid B4Work `/files/<32hex>/<name>` addresses.
 */
export function isAllowedLinkHref(raw: string): boolean {
  const normalized = scrubUrlControlChars(raw);
  const slashNormalized = normalized.replace(/\\/g, "/");
  if (!normalized || slashNormalized.startsWith("//")) return false;
  if (normalized.startsWith("#")) return normalized.length > 1;
  if (readFileAddress(normalized) !== null) return true;
  if (/^https?:\/\//i.test(normalized)) {
    if (/^https?:\/\/[/\\]/i.test(normalized)) return false;
    try {
      const url = new URL(normalized);
      return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.host);
    } catch {
      return false;
    }
  }
  if (/^(?:mailto|tel):\S/i.test(normalized)) return true;
  return false;
}

/**
 * The host of an external `https://` picture URL, or null for own `/files/...`, same-origin,
 * loopback/LAN/private, cleartext `http://`, relative, malformed, or non-https addresses.
 */
export function externalPictureSite(raw: string): string | null {
  const normalized = scrubUrlControlChars(raw);
  const slashNormalized = normalized.replace(/\\/g, "/");
  if (
    !normalized ||
    slashNormalized.startsWith("//") ||
    !/^https:\/\//i.test(normalized) ||
    /^https:\/\/[/\\]/i.test(normalized)
  ) {
    return null;
  }
  try {
    const url = new URL(normalized);
    if (url.protocol !== "https:" || !url.host) return null;
    if (isInternalPictureUrl(url)) return null;
    return url.host;
  } catch {
    return null;
  }
}

/** Whether an address may be loaded as a picture (own `/files/...` or a public `https://` site). */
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
