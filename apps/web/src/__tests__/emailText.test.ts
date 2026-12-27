import { expect, it } from "vitest";
import { EMAIL_MARKDOWN, EMAIL_TEXT } from "../../../../tests/fixtures/emailText.ts";
import { markdownToSafePreviewHtml } from "../lib/markdown.ts";

/** Without indents and empty lines, which formatting turns into space around the text. */
function lines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

it("shows an email in an item's notes as it was sent", () => {
  const box = document.createElement("div");
  box.innerHTML = markdownToSafePreviewHtml(EMAIL_MARKDOWN, {
    interactiveChecklists: true,
    linkRemoteImages: true,
  });
  for (const br of box.querySelectorAll("br")) br.replaceWith("\n");

  // An address in angle brackets is shown as a link instead
  const sent = EMAIL_TEXT.replace(/<(https:[^>]*)>/g, "$1");
  expect(lines(box.textContent ?? "")).toEqual(lines(sent));

  const links = [...box.querySelectorAll("a")];
  expect(links.length).toBeGreaterThan(5);
  for (const link of links) {
    const target = decodeURI(link.getAttribute("href") ?? "");
    expect(link.textContent).toBe(target.replace("http://www.", "www."));
  }
  expect(box.querySelectorAll("button, img, strong, em, del, ul, ol, table")).toHaveLength(0);
});
