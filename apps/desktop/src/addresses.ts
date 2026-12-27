import { validateItemLinkUrl } from "@b4work/contracts/itemLinks";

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
