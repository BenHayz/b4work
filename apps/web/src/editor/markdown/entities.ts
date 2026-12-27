const ENTITY_RE = /&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][a-z\d]*);/gi;

/** Turns `&amp;`, `&hellip;`, `&#8230;` and so on into the characters they stand for. */
export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(ENTITY_RE, (entity) => {
    // Browsers know all 2,231 names. Inside a text area, nothing can run.
    const area = document.createElement("textarea");
    area.innerHTML = entity;
    return area.value;
  });
}
