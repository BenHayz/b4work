import { describe, expect, it } from "vitest";
import {
  extractItemMentions,
  formatItemMention,
  itemMentionMatchesId,
  parseItemMentionHref,
  replaceWikiLinkWithItemMention,
  rewriteItemMentionIds,
} from "../itemMentions.ts";
import { applyFindReplace } from "../textDiff.ts";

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

describe("applyFindReplace item-mention fallback", () => {
  it("matches legacy task:<prefix> and renamed [Old](b4work://item/<id>) mentions using expanded agent text", () => {
    const legacySource =
      "First `task:2a1ced57`, then check `task:9f8e7d` and `task:9f8e7d6c-2222-4000-8000-000000000002`.";
    const r1 = applyFindReplace(legacySource, {
      find: "First [Ask for a second quote](b4work://item/2a1ced57), then check [Order tiles](b4work://item/9f8e7d6c) and [Order tiles](b4work://item/9f8e7d6c).",
      replaceWith: "All done ($& / $1)!",
    });
    expect(r1).toEqual({
      ok: true,
      content: "All done ($& / $1)!",
      replacements: 1,
      lines: ["All done ($& / $1)!"],
    });

    const renamedSource = `Follow up on [Old tile name](b4work://item/${ID_A}) with \`task:deadbeef\` pending.`;
    const r2 = applyFindReplace(renamedSource, {
      find: "Follow up on [New tile name](b4work://item/2a1ced57) with `task:deadbeef` pending.",
      replaceWith: `Completed [New tile name](b4work://item/${ID_A}).`,
    });
    expect(r2).toMatchObject({
      ok: true,
      content: `Completed [New tile name](b4work://item/${ID_A}).`,
      replacements: 1,
    });
  });

  it("respects unique-match vs everywhere: true across heterogeneous mention forms and supports deletion", () => {
    const source = [
      "- Check `task:2a1ced57` now",
      `- Check [Old title](b4work://item/${ID_A}) now`,
    ].join("\n");

    expect(
      applyFindReplace(source, {
        find: "- Check [Live title](b4work://item/2a1ced57) now",
        replaceWith: "- Checked",
      }),
    ).toEqual({ ok: false, reason: "multiple_matches", count: 2 });

    const all = applyFindReplace(source, {
      find: "- Check [Live title](b4work://item/2a1ced57) now",
      replaceWith: "- Checked",
      everywhere: true,
    });
    expect(all).toEqual({
      ok: true,
      content: "- Checked\n- Checked",
      replacements: 2,
      lines: ["- Checked", "- Checked"],
    });

    const removed = applyFindReplace("Before `task:2a1ced57` after", {
      find: "[Live title](b4work://item/2a1ced57)",
      replaceWith: "",
    });
    expect(removed).toMatchObject({ ok: true, content: "Before  after", replacements: 1 });
  });

  it("keeps exact literal matches authoritative, respects code fences, handles CRLF, and never confuses distinct IDs", () => {
    // Exact literal match takes precedence over fallback
    const literalFirst = "A `task:2a1ced57` and B [Exact](b4work://item/2a1ced57)";
    expect(
      applyFindReplace(literalFirst, {
        find: "[Exact](b4work://item/2a1ced57)",
        replaceWith: "[Updated](b4work://item/2a1ced57)",
      }),
    ).toMatchObject({
      ok: true,
      content: "A `task:2a1ced57` and B [Updated](b4work://item/2a1ced57)",
      replacements: 1,
    });

    // Fenced code blocks in source are NEVER matched by mention fallback
    const fencedOnly = "```md\nSee `task:2a1ced57`.\n```";
    expect(
      applyFindReplace(fencedOnly, {
        find: "See [Live](b4work://item/2a1ced57).",
        replaceWith: "Nope",
      }),
    ).toEqual({ ok: false, reason: "not_found", count: 0 });

    // A find snippet starting at a closing fence followed by a real mention still matches cleanly
    const afterFence = "```ts\nconst x = 1;\n```\nFollow up on `task:2a1ced57`.";
    expect(
      applyFindReplace(afterFence, {
        find: "```\nFollow up on [Live](b4work://item/2a1ced57).",
        replaceWith: "```\nDone.",
      }),
    ).toMatchObject({
      ok: true,
      content: "```ts\nconst x = 1;\n```\nDone.",
      replacements: 1,
    });

    // CRLF source matched cleanly by LF find with expanded mention
    const crlfSource = "Line 1\r\nSee `task:2a1ced57`\r\nLine 3";
    expect(
      applyFindReplace(crlfSource, {
        find: "Line 1\nSee [Live](b4work://item/2a1ced57)",
        replaceWith: "Line 1\nDone",
      }),
    ).toMatchObject({
      ok: true,
      content: "Line 1\r\nDone\r\nLine 3",
      replacements: 1,
    });

    // Distinct IDs sharing a 6-char prefix must not match each other
    expect(
      applyFindReplace("Task `task:aaaaaa11`", {
        find: "Task [Other](b4work://item/aaaaaa22)",
        replaceWith: "Updated",
      }),
    ).toEqual({ ok: false, reason: "not_found", count: 0 });
  });
});
