/** What a link is called if nobody gives it a name, such as "example.com/plan". */
export function shortAddress(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol === "message:") return "Email message";
  if (parsed.protocol === "obsidian:") {
    const file = parsed.searchParams.get("file") ?? parsed.searchParams.get("name");
    const leaf = file?.split("/").filter(Boolean).at(-1);
    const vault = parsed.searchParams.get("vault");
    if (leaf) return `Obsidian: ${leaf}`;
    if (vault) return `Obsidian: ${vault}`;
    return "Obsidian";
  }
  if (parsed.protocol === "notion:") {
    const end = parsed.pathname.split("/").filter(Boolean).slice(-1).join("/");
    if (end) return `Notion: ${end}`;
    return parsed.hostname && parsed.hostname !== "www.notion.so"
      ? `Notion: ${parsed.hostname}`
      : "Notion";
  }
  const { hostname, pathname } = parsed;
  const end = pathname.split("/").filter(Boolean).slice(-2).join("/");
  return end ? `${hostname}/${end}` : hostname;
}

/** What someone means by an address that they typed, such as "example.com/menu" or "me@example.com". */
export function completeAddress(typed: string): string {
  const address = typed.trim();
  if (/^[^\s@/:]+@[^\s@/]+\.[^\s@/]+$/.test(address)) return `mailto:${address}`;
  // "example.com/menu" is a site, "/menu" and "#menu" are not
  if (/^[^\s/:?#@]+\.[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i.test(address)) return `https://${address}`;
  // Hardly any site on this computer or in the home network has a certificate
  if (/^(?:localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:[/?#]|$)/i.test(address)) {
    return `http://${address}`;
  }
  return address;
}
