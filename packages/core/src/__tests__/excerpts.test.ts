import { searchWords } from "@b4work/contracts/searchWords";
import { inPlainWords } from "@b4work/contracts/wikiLinks";
import { describe, expect, it } from "vitest";
import { excerptAroundLink, excerptAroundWords } from "../excerpts.ts";
import { toMarkdown } from "../plainText.ts";

const around = (text: string) => excerptAroundLink(text, "Plan");
const find = (typed: string, text: string) => excerptAroundWords(text, searchWords(typed));

describe("the words around a link to a page", () => {
  it("shows the line with the link, without Markdown", () => {
    expect(around("# Shop\n\nAsk **Jo** about the [[plan]], _today_.\n\nMore")).toBe(
      "Ask Jo about the plan, today.",
    );
    expect(around("- [ ] Read [[Plan|what we want]] and [[Costs]]")).toBe(
      "Read what we want and Costs",
    );
    expect(around("> [!NOTE] See [the site](https://example.com) and [[Plan#Costs]]")).toBe(
      "See the site and Plan",
    );
    expect(around("## 2027: [[Plan]]")).toBe("2027: Plan");
    expect(around("| Rent | [[Plan\\|here]] | 1,200 |")).toBe("Rent, here, 1,200");
  });

  it("skips links in code, but shows the code", () => {
    expect(around("`[[Plan]]` is a link\r\n\r\nRun `make` for the [[Plan]]")).toBe(
      "Run make for the Plan",
    );
    expect(around("```\n[[Plan]]\n```\nNothing here")).toBe("");
    expect(around("Look at `task:3fa85f64` and the [[Plan]]")).toBe("Look at … and the Plan");
  });

  it("cuts long lines between two words", () => {
    const words = Array.from({ length: 40 }, (_, index) => `word${index}`);
    const text = [...words.slice(0, 20), "[[Plan]]", ...words.slice(20)].join(" ");
    const snippet = around(text);
    expect(snippet).toMatch(/^… ?word\d+ .* word19 Plan word20 .* word\d+…$/);
    expect(snippet.length).toBeLessThan(135);
    const oneWord = around(`${"a".repeat(300)}[[Plan]]${"b".repeat(300)}`);
    expect(oneWord).toMatch(/^…Planb+…$/);
  });
});

describe("the words around those of a search", () => {
  it("shows the line that has the most of them", () => {
    const page = "# Budget\n\nThe rent is due.\n\n- [ ] Pay the **rent** for _March_\n- March";
    expect(find("rent march", page)).toBe("Pay the rent for March");
    expect(find("rent", page)).toBe("The rent is due.");
    expect(find("café", "At the Cafe\u0301, at nine")).toBe("At the Cafe\u0301, at nine");
    expect(find("tax", page)).toBe("");
  });

  it("starts close to the first of them, because there is little room", () => {
    const text = `${"word ".repeat(200)}needle ${"more ".repeat(200)}`;
    const excerpt = find("needle", text);
    expect(excerpt).toMatch(/^…(?:word ){1,6}needle more .* more…$/);
    expect(excerpt.length).toBeLessThan(135);
    expect(find("needle", `needle ${"[](x)".repeat(200)}`)).toBe("needle…");
  });

  it("leaves out what nobody sees", () => {
    expect(find("example", "[The site](https://example.com) of an example")).toBe(
      "The site of an example",
    );
    expect(find("example", "[The site](https://example.com)\n<!-- example -->")).toBe("");
    expect(find("example", "<https://example.com/a_b_c>")).toBe("https://example.com/a_b_c");
    expect(find("setup", "```sh\npnpm setup --yes\n```")).toBe("pnpm setup --yes");
  });
});

describe("a line in plain words", () => {
  it("has no formatting", () => {
    expect(
      inPlainWords("**Bold**, _italic_, ~~gone~~, `code` and [a link](https://e.com/a_(b))"),
    ).toBe("Bold, italic, gone, code and a link");
    expect(inPlainWords("First<br>second &amp; ![a picture](/files/1.png) &copy;")).toBe(
      "First second & a picture &copy;",
    );
    expect(inPlainWords("5 * 4 * 3 in file_name_1.txt")).toBe("5 * 4 * 3 in file_name_1.txt");
  });

  it("says what a plain text said before it became Markdown", () => {
    const pieces = [
      ...[
        "*",
        "_",
        "~~",
        "`",
        "[",
        "]",
        "(",
        ")",
        "<",
        ">",
        "&amp;",
        "&",
        "\\",
        "|",
        "#",
        "1.",
        "-",
      ],
      ...["[[Plan]]", "[a](b)", "<b>", "<!--", "file_name", "2*3", "www.example.com", "word", "é"],
    ];
    let seed = 7;
    const next = (count: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % count;
    };
    for (let round = 0; round < 3000; round += 1) {
      const text = Array.from({ length: 1 + next(8) }, () => pieces[next(pieces.length)])
        .join(next(2) ? " " : "")
        .replace(/\s+/g, " ");
      expect(inPlainWords(toMarkdown(text)), text).toBe(text);
    }
  });
});
