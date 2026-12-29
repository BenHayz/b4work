/**
 * Builds the single-line JavaScript bookmarklet that sends the open browser page's title, address,
 * and selected text to B4Work. Nothing is saved until the user presses Enter in B4Work.
 */
export function buildBrowserBookmarklet(
  target: { kind: "web"; origin: string } | { kind: "desktop" },
): string {
  const select = "var s=String(getSelection()||'').trim().slice(0,2000);";
  const query = "'&url='+encodeURIComponent(location.href)+(s?'&notes='+encodeURIComponent(s):'')";
  if (target.kind === "desktop") {
    return (
      `javascript:(()=>{${select}` +
      `location.href='b4work://add?text='+encodeURIComponent(document.title)+${query}` +
      "})()"
    );
  }
  const safeOrigin = sanitizeBookmarkletOrigin(target.origin);
  return (
    `javascript:(()=>{${select}` +
    `open('${safeOrigin}/?capture='+encodeURIComponent(document.title)+${query},'_blank','noopener')` +
    "})()"
  );
}

function sanitizeBookmarkletOrigin(rawOrigin: string): string {
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // Fall back to the default local address
  }
  return "http://127.0.0.1:4310";
}
