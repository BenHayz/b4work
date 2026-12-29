export { shortAddress } from "@b4work/contracts/itemLinks";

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
