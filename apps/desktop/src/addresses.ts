import { readFileAddress } from "@b4work/contracts/files";
import { validateItemLinkUrl } from "@b4work/contracts/itemLinks";
import { cleanLine } from "@b4work/contracts/text";

/**
 * What an address leads to: a "page" of B4Work, a "file" in it, or something "outside", which
 * belongs in the browser, the email app, or an approved note app (`message:`, `obsidian:`,
 * `notion:`). Others could start any program, so they lead nowhere.
 */
export function kindOf(address: string, home: string): "page" | "file" | "outside" | null {
  if (!URL.canParse(address)) return null;
  const { origin, pathname, protocol } = new URL(address);
  if (origin === new URL(home).origin) return pathname.startsWith("/files/") ? "file" : "page";
  if (["http:", "https:", "mailto:", "tel:"].includes(protocol)) return "outside";
  return validateItemLinkUrl(address, { allowAppSchemes: true }).ok ? "outside" : null;
}

/**
 * The readable filename from a `/files/...` URL (such as `notes.txt` or `plan.svg`), used as the
 * title of a standalone file window when the file brings no title of its own.
 */
export function fileTitleOf(address: string): string | null {
  const pathname = URL.canParse(address)
    ? new URL(address).pathname
    : address.startsWith("/")
      ? (address.split(/[?#]/, 1)[0] ?? "")
      : "";
  if (!pathname.startsWith("/files/")) return null;

  const parsed = readFileAddress(pathname);
  if (parsed) {
    const clean = cleanLine(parsed.name);
    return clean && clean !== "." && clean !== ".." ? clean : null;
  }

  const segments = pathname.slice("/files/".length).split("/").filter(Boolean);
  if (segments.length === 0) return null;
  // A bare content hash without a filename segment has no user-facing name to show
  if (segments.length === 1 && /^[0-9a-f]{32}$/i.test(segments[0] ?? "")) return null;
  const raw = segments.at(-1) ?? "";
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  if (decoded === "." || decoded === ".." || /[/\\]/.test(decoded)) return null;
  const clean = cleanLine(decoded);
  return clean && clean !== "." && clean !== ".." ? clean : null;
}

/** Whether a `page-title-updated` event carries an explicit, non-empty document title. */
export function shouldUseExplicitPageTitle(title: string, explicitSet: boolean): boolean {
  return explicitSet && cleanLine(title).length > 0;
}
