import { describe, expect, it } from "vitest";
import { cleanLine, dropQuotedHistory, htmlToText, readEmail } from "../emailMessage.ts";

const encode = (lines: readonly string[]) => new TextEncoder().encode(lines.join("\r\n"));

const HEADERS = [
  "From: =?utf-8?Q?=C3=81lex_Doe?= <alex@example.com>",
  "Subject: =?utf-8?B?Q2Fmw6k=?= plan",
  "MIME-Version: 1.0",
];

describe("readEmail", () => {
  it("prefers the plain text and lists the attachments", async () => {
    const email = await readEmail(
      encode([
        ...HEADERS,
        "Content-Type: multipart/mixed; boundary=outer",
        "",
        "--outer",
        "Content-Type: multipart/alternative; boundary=inner",
        "",
        "--inner",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Hello  ",
        "",
        "",
        "",
        "there\u0007",
        "--inner",
        "Content-Type: text/html; charset=utf-8",
        "",
        "<p>Hello from HTML</p>",
        "--inner--",
        "--outer",
        'Content-Type: application/pdf; name="plan.pdf"',
        'Content-Disposition: attachment; filename="../\u202eplan.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        "SGVsbG8=",
        "--outer--",
      ]),
    );
    expect(email).toEqual({
      fromName: "Álex Doe",
      fromAddress: "alex@example.com",
      subject: "Café plan",
      text: "Hello\n\nthere",
      attachments: [{ name: "../plan.pdf", sizeBytes: 5 }],
      autoReply: "no",
    });
  });

  it("turns an email that only has HTML into text", async () => {
    const email = await readEmail(
      encode([...HEADERS, "Content-Type: text/html", "", "<div>One</div><div>Two</div>"]),
    );
    expect(email.text).toBe("One\nTwo");
  });

  it("includes the text of a forwarded email", async () => {
    const email = await readEmail(
      encode([
        ...HEADERS,
        "Content-Type: multipart/mixed; boundary=b",
        "",
        "--b",
        "Content-Type: text/plain",
        "",
        "Please handle this.",
        "--b",
        "Content-Type: message/rfc822",
        "",
        "From: office@example.org",
        "Subject: Your request",
        "",
        "It is ready.",
        "--b--",
      ]),
    );
    expect(email.text).toMatch(
      /^Please handle this\.[\s\S]*office@example\.org[\s\S]*It is ready\.$/,
    );
  });

  it.each([
    [["Auto-Submitted: auto-replied"], "yes"],
    [["Auto-Submitted: Auto-Replied (vacation)"], "yes"],
    [["X-Autoreply: yes"], "yes"],
    [["X-Autorespond: Holiday"], "yes"],
    [["Auto-Submitted: auto-generated", "In-Reply-To: <1@example.com>"], "maybe"],
    [["Auto-Submitted: auto-generated; x=1", "References: <1@example.com>"], "maybe"],
    [["Auto-Submitted: auto-generated"], "no"],
    [["Auto-Submitted: no", "In-Reply-To: <1@example.com>"], "no"],
  ])("tells whether it's an automatic reply: %j is %s", async (headers, expected) => {
    const email = await readEmail(encode([...HEADERS, ...headers, "", "Hi"]));
    expect(email.autoReply).toBe(expected);
  });

  it("removes invisible and text-reordering characters from subjects, names and bodies", async () => {
    const hidden = [..."Hidden instruction"]
      .map((char) => String.fromCodePoint(0xe0000 + char.charCodeAt(0)))
      .join("");
    const email = await readEmail(
      encode([
        ...HEADERS,
        "Content-Type: text/plain; charset=utf-8",
        "",
        `Book it.${hidden} Pay \u202e005\u202c euros. Code A\u200bB\u2060C. Family \u{1f468}\u200d\u{1f469} \u2764\ufe0f`,
      ]),
    );
    expect(email.text).toBe(
      "Book it. Pay 005 euros. Code ABC. Family \u{1f468}\u200d\u{1f469} \u2764\ufe0f",
    );
    expect(htmlToText("Pay &#x202e;005&#x202c; &#xe0041;euros")).toBe("Pay 005 euros");
    expect(cleanLine(`Book${hidden} \u200bvenue`)).toBe("Book venue");
  });

  it("manages without a subject, a sender's name or a body", async () => {
    expect(await readEmail(encode(["From: alex@example.com", "", ""]))).toEqual({
      fromName: "",
      fromAddress: "alex@example.com",
      subject: "",
      text: "",
      attachments: [],
      autoReply: "no",
    });
  });
});

describe("htmlToText", () => {
  it("keeps the structure and the links, and drops what isn't shown", () => {
    const html = `<html><head><title>T</title><style>p > a {}</style></head><body><!-- <p>no</p> -->
      <h1>Plan</h1><p>Hello <b>there</b>,<br>see <a class="x" href="https://example.com/a?b=1&amp;c=2">the
      file</a> or <a href='https://example.com'>https://example.com</a>.</p>
      <SCRIPT>if (a < b) alert("<p>no</p>")</SCRIPT>
      <ul><li>One</li><li>Two &amp; three</li></ul>
      <table><tr><td>A</td><td>1</td></tr><tr><td>B</td><td>2</td></tr></table>
      <a href="javascript:alert(1)">Click</a> <a href="mailto:x@example.com">mail</a></body></html>`;
    expect(htmlToText(html)).toBe(
      [
        "Plan",
        "",
        "Hello there,",
        "see the file (https://example.com/a?b=1&c=2) or https://example.com.",
        "",
        "- One",
        "- Two & three",
        "",
        "A 1",
        "B 2",
        "",
        "Click mail",
      ].join("\n"),
    );
  });

  it("copes with broken markup and odd entities", () => {
    expect(htmlToText("1 < 2 &lt;b&gt;&nbsp;&#8364;&#x20AC;&bogus;&#0; &#99999999;")).toBe(
      "1 < 2 <b> €€&bogus; &#99999999;",
    );
    expect(htmlToText("text <b")).toBe("text");
    expect(htmlToText("a<!-- never closed")).toBe("a");
    expect(htmlToText("a<style>never closed")).toBe("a");
    expect(htmlToText("İ<style>x</style>after")).toBe("İafter");
  });

  it("isn't slowed down by hostile markup", () => {
    const started = performance.now();
    for (const part of [
      "<",
      "<p>",
      "<b>x",
      "<br>x",
      "<a href=",
      "<style",
      "<!--",
      "</a> ",
      "&",
      "<td>",
    ]) {
      htmlToText(part.repeat(300_000));
    }
    htmlToText(`<a ${"href ".repeat(200_000)}>`);
    htmlToText(" ".repeat(2_000_000));
    // Guard against quadratic parsing while leaving ample room on busy machines (#21)
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("dropQuotedHistory", () => {
  it.each([
    "On Tue, Dec 22, 2026 at 10:00 AM Alex Doe <alex@example.com> wrote:",
    "On Tue, Dec 22, 2026 at 10:00 AM Alex Doe\n<alex@example.com> wrote:",
    "Am 22.12.2026 um 10:00 schrieb Alex Doe <alex@example.com>:",
    "Le 22 déc. 2026 à 10h00, Alex Doe a écrit :",
    "Please call at 10:30 and read this out:",
  ])("leaves out what is quoted after %j, and says so", (intro) => {
    expect(dropQuotedHistory(`Yes, go ahead.\n\n${intro}\n\n> Shall I?\n>\n> > Hi\n\n`)).toBe(
      `Yes, go ahead.\n\n${intro}\n[Quoted text left out here. It's in the email.]`,
    );
  });

  it.each([
    "Please use this text:\n\n> We are closed on Friday.",
    "On Tue at 10:00 Alex wrote:\n> Shall I?\n\nYes.",
    "On Tue at 10:00 Alex wrote:\n> Shall I?",
    "No quote here, ends at 10:00:",
    "",
  ])("keeps %j", (text) => {
    expect(dropQuotedHistory(text)).toBe(text);
  });

  it("isn't slowed down by one huge line", () => {
    const text = `Hi\n${"1:11 ".repeat(20_000)}\n> quoted`;
    const started = performance.now();
    expect(dropQuotedHistory(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

it("cleanLine keeps emoji and removes what could disturb a line", () => {
  expect(cleanLine(" a\u0000b\u001b[31m\n\tc \u{1f468}\u200d\u{1f469} \u202egpj.exe ")).toBe(
    "a b [31m c \u{1f468}\u200d\u{1f469} gpj.exe",
  );
});
