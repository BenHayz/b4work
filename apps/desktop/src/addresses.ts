/**
 * What an address leads to: a "page" of B4Work, a "file" in it, or something "outside", which
 * belongs in the browser or the email app. Others could start any program, so they lead nowhere.
 */
export function kindOf(address: string, home: string): "page" | "file" | "outside" | null {
  if (!URL.canParse(address)) return null;
  const { origin, pathname, protocol } = new URL(address);
  if (origin === new URL(home).origin) return pathname.startsWith("/files/") ? "file" : "page";
  return ["http:", "https:", "mailto:", "tel:"].includes(protocol) ? "outside" : null;
}
