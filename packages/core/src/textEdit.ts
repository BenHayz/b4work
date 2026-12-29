import { createHash } from "node:crypto";
import { applyFindReplace, type TextEdit } from "@b4work/contracts";
import type { TextEditEffect } from "./context.ts";
import { B4WorkError } from "./errors.ts";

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

export interface TargetedEditPatch {
  find?: string;
  replaceWith?: string;
  everywhere?: boolean;
}

/** Validates pairing of `find`, `replaceWith`, `everywhere`, and any whole-text field. */
export function assertValidTargetedEditPatch(
  patch: TargetedEditPatch,
  wholeTextPresent: boolean,
  wholeTextFieldLabel: string,
): boolean {
  const hasFind = patch.find !== undefined;
  const hasReplace = patch.replaceWith !== undefined;
  if (!hasFind && !hasReplace && patch.everywhere === undefined) return false;
  if (hasFind && !hasReplace) {
    throw new B4WorkError(
      "VALIDATION",
      "Give replaceWith alongside find (use an empty string to remove it).",
    );
  }
  if (!hasFind && hasReplace) {
    throw new B4WorkError("VALIDATION", "Give find alongside replaceWith.");
  }
  if (patch.everywhere !== undefined && !hasFind) {
    throw new B4WorkError(
      "VALIDATION",
      "everywhere only works together with find and replaceWith.",
    );
  }
  if (wholeTextPresent) {
    throw new B4WorkError(
      "VALIDATION",
      `Use either find and replaceWith, or ${wholeTextFieldLabel}, not both.`,
    );
  }
  return true;
}

/**
 * Applies a targeted literal find/replace edit (with equivalent item-mention fallback when a
 * literal match fails), throwing clear plain-language B4WorkErrors on failure.
 */
export function applyTargetedTextEdit(
  source: string,
  title: string,
  patch: TargetedEditPatch,
): { content: string; effect: TextEditEffect } {
  const res = applyFindReplace(source, {
    find: patch.find ?? "",
    replaceWith: patch.replaceWith ?? "",
    everywhere: patch.everywhere,
  });
  if (!res.ok) {
    if (res.reason === "empty_find") {
      throw new B4WorkError("VALIDATION", "find can't be empty.");
    }
    if (res.reason === "not_found") {
      throw new B4WorkError(
        "CONFLICT",
        `Could not find that text in "${title}". Read it again to check the exact wording.`,
        { reason: "find_not_found", title },
      );
    }
    throw new B4WorkError(
      "CONFLICT",
      `Found that text ${res.count} times in "${title}", so nothing was changed. Include more surrounding text to pick one place, or set everywhere: true to change all ${res.count}.`,
      { reason: "find_multiple_matches", title, count: res.count },
    );
  }
  return {
    content: res.content,
    effect: { replacements: res.replacements, lines: res.lines },
  };
}
