import { createHash } from "node:crypto";
import type { TextEdit } from "@b4work/contracts";

/** Characters kept on both sides of a change, so that people can tell where it was made. */
const CONTEXT_CHARS = 24;
const SECOND_HALF_OF_PAIR = /[\uDC00-\uDFFF]/;

export function hashText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function isTextEdit(value: unknown): value is TextEdit {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<TextEdit>).at === "number" &&
    typeof (value as Partial<TextEdit>).text === "string" &&
    typeof (value as Partial<TextEdit>).sha256 === "string"
  );
}

/** Finds the part of a text that a change replaced. `removed` counts the characters it took out. */
export function diffText(
  before: string,
  after: string,
): { before: TextEdit; after: TextEdit; removed: number } {
  const shared = Math.min(before.length, after.length);
  let start = 0;
  while (start < shared && before[start] === after[start]) start += 1;
  let tail = 0;
  while (tail < shared - start && before.at(-1 - tail) === after.at(-1 - tail)) tail += 1;
  const removed = before.length - start - tail;

  start = Math.max(0, start - CONTEXT_CHARS);
  tail = Math.max(0, tail - CONTEXT_CHARS);
  // An emoji takes two places in a string: never cut one in half
  if (start > 0 && SECOND_HALF_OF_PAIR.test(before.charAt(start))) start -= 1;
  if (tail > 0 && SECOND_HALF_OF_PAIR.test(before.charAt(before.length - tail))) tail -= 1;

  const side = (text: string): TextEdit => ({
    at: start,
    text: text.slice(start, text.length - tail),
    sha256: hashText(text),
  });
  return { before: side(before), after: side(after), removed };
}

/** Both sides as people read them, with "…" where there was more text around the change. */
export function excerpts(before: TextEdit, after: TextEdit): [string, string] {
  const shared = Math.min(before.text.length, after.text.length);
  let tail = 0;
  while (tail < shared && before.text.at(-1 - tail) === after.text.at(-1 - tail)) tail += 1;
  const start = before.at > 0 ? "…" : "";
  const end = tail >= CONTEXT_CHARS ? "…" : "";
  return [`${start}${before.text}${end}`, `${start}${after.text}${end}`];
}

/** Turns the text that a change left behind (`after`) back into the one it started from. */
export function revertText(text: string, before: TextEdit, after: TextEdit): string {
  return text.slice(0, after.at) + before.text + text.slice(after.at + after.text.length);
}
