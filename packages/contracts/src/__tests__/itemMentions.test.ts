import { describe, expect, it } from "vitest";
import {
  extractItemMentions,
  formatItemMention,
  itemMentionMatchesId,
  parseItemMentionHref,
  replaceWikiLinkWithItemMention,
  rewriteItemMentionIds,
} from "../itemMentions.ts";

const ID_A = "2a1ced57-1111-4000-8000-000000000001";
const ID_B = "9f8e7d6c-2222-4000-8000-000000000002";

describe("itemMentions", () => {
  it("parses b4work://item/<id> URIs and rejects invalid ones", () => {
    expect(parseItemMentionHref(`b4work://item/${ID_A}`)).toBe(ID_A);
    expect(parseItemMentionHref("b4work://item/2a1ced57")).toBe("2a1ced57");
    expect(parseItemMentionHref("<b4work://item/2A1CED57>")).toBe("2A1CED57");
    expect(parseItemMentionHref("b4work://item/abc")).toBeNull();
    expect(parseItemMentionHref("b4work://item/not-a-hex-id")).toBeNull();
    expect(parseItemMentionHref("https://example.com/2a1ced57")).toBeNull();
  });

  it("extracts readable and legacy mentions while ignoring code blocks and inline code", () => {
    const md = [
      `First [Ask for a second quote](b4work://item/${ID_A}), then \`task:9f8e7d6c\`.`,
      "Escaped \\[not a link](b4work://item/1234abcd) and image ![alt](b4work://item/1234abcd).",
      "Inline code `[Skip](b4work://item/1234abcd)` and double `` `task:1234abcd` ``.",
      "```md",
      `[In fence](b4work://item/${ID_A}) and \`task:9f8e7d6c\``,
      "```",
      `In brackets: [Fix \\[bug\\] soon](b4work://item/${ID_B})`,
    ].join("\n");

    const found = extractItemMentions(md);
    expect(found.map(({ kind, id, label }) => ({ kind, id, label }))).toEqual([
      { kind: "link", id: ID_A, label: "Ask for a second quote" },
      { kind: "legacy", id: "9f8e7d6c", label: null },
      { kind: "link", id: ID_B, label: "Fix [bug] soon" },
    ]);
  });

  it("formats mentions with bracket/backslash escaping", () => {
    expect(formatItemMention("Ask for a second quote", ID_A)).toBe(
      `[Ask for a second quote](b4work://item/${ID_A})`,
    );
    expect(formatItemMention("Fix [A\\B]\nnow", "2a1ced57")).toBe(
      "[Fix \\[A\\\\B\\] now](b4work://item/2a1ced57)",
    );
  });

  it("matches full IDs and prefixes accurately", () => {
    expect(itemMentionMatchesId("2a1ced57", ID_A)).toBe(true);
    expect(itemMentionMatchesId(ID_A.toUpperCase(), ID_A)).toBe(true);
    expect(itemMentionMatchesId("2a1ced58", ID_A)).toBe(false);
    expect(itemMentionMatchesId("2a1ce", ID_A)).toBe(false);
  });

  it("rewrites full and prefix mentions across both formats while skipping non-remapped/ambiguous IDs", () => {
    const newA = "aaaaaaaa-9999-4000-8000-000000000099";
    const idMap = new Map([[ID_A, newA]]);
    const md = [
      `See [Ask for a second quote](b4work://item/${ID_A})`,
      "Short [Quote](b4work://item/2a1ced57)",
      "Legacy `task:2a1ced57` and untouched `task:9f8e7d6c`",
      "```",
      `[Code](b4work://item/${ID_A}) and \`task:2a1ced57\``,
      "```",
    ].join("\n");

    const { content, replacements } = rewriteItemMentionIds(md, idMap, new Set([ID_A, ID_B]));
    expect(replacements).toBe(3);
    expect(content).toBe(
      [
        `See [Ask for a second quote](b4work://item/${newA})`,
        `Short [Quote](b4work://item/${newA})`,
        "Legacy `task:aaaaaaaa` and untouched `task:9f8e7d6c`",
        "```",
        `[Code](b4work://item/${ID_A}) and \`task:2a1ced57\``,
        "```",
      ].join("\n"),
    );
  });

  it("replaces [[Title]] wiki links with item mentions while preserving code regions", () => {
    const md = "Check [[Order the tiles]] and `[[Order the tiles]]` and [[Meeting two]].";
    const { content, replacements } = replaceWikiLinkWithItemMention(md, "order the tiles", {
      id: ID_A,
      title: "Order the tiles",
    });
    expect(replacements).toBe(1);
    expect(content).toBe(
      `Check [Order the tiles](b4work://item/${ID_A}) and \`[[Order the tiles]]\` and [[Meeting two]].`,
    );
  });
});
