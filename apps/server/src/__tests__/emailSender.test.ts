import { describe, expect, it } from "vitest";
import { checkSender, MAX_HEADERS_LEN } from "../emailSender.ts";

const PASS =
  "mx.google.com; dkim=pass header.i=@example.com header.s=s1 header.b=abc; spf=pass (google.com: domain of alex@example.com designates 192.0.2.1 as permitted sender) smtp.mailfrom=alex@example.com; dmarc=pass (p=NONE sp=QUARANTINE dis=NONE) header.from=example.com";

function check(
  headers: readonly string[],
  more: {
    authServer?: string;
    address?: string;
    /** Whole header lines. */
    to?: string;
    date?: string;
    messageId?: string;
  } = {},
) {
  const { authServer = "mx.google.com", address = "tasks@example.com" } = more;
  const to = more.to ?? `To: ${address}`;
  const date = more.date ?? "Date: Tue, 22 Dec 2026 10:00:00 +0000";
  const messageId = more.messageId ?? "Message-ID: <1@example.com>";
  const lines = [...headers, to, date, messageId, "Subject: Hi", "", "From: body@example.com"];
  return checkSender(lines.join("\r\n"), {
    address,
    approvedSenders: ["alex@example.com", "sam@example.com"],
    authServer,
    receivedAt: "2026-12-22T10:00:05.000Z",
  });
}

const FROM_ALEX = [`Authentication-Results: ${PASS}`, "From: alex@example.com"];

/** An email from Alex whose own mail server wrote this result. */
const withResult = (result: string, authServer?: string) =>
  check([`Authentication-Results: ${result}`, "From: Alex Doe <alex@example.com>"], { authServer });

describe("checkSender", () => {
  it.each([
    "alex@example.com",
    "<alex@example.com>",
    "Alex Doe <alex@example.com>",
    '"Doe, Alex (Work)" <Alex@Example.com>',
    '"alex@example.com" <alex@example.com>',
    "=?utf-8?Q?=C3=81lex_Doe?= <alex@example.com>",
    "=?UTF-8?Q?M=C3=BCller,_=C3=81lex?= <alex@example.com>",
    "=?UTF-8?Q?Name_(Work)?= <alex@example.com>",
    "=?UTF-8?Q?Dept:_Alex;_Ops?= <alex@example.com>",
    "Dr. =?UTF-8?Q?M=C3=BCller,?= =?UTF-8?B?w4FsZXg=?= <alex@example.com>",
    "=?UTF-8*en?Q?Alex_(Home)?= <alex@example.com>",
    '"A \\"B\\" C" <alex@example.com>',
    '"Doe, \\"Alex\\" \\\\ Work" <alex@example.com>',
    "\u00c1lex Doe <alex@example.com>",
  ])("accepts an approved sender the mail server confirmed: %s", (from) => {
    expect(check([`Authentication-Results: ${PASS}`, `From: ${from}`])).toEqual({
      result: "confirmed",
      address: "alex@example.com",
      messageId: "<1@example.com>",
    });
  });

  it("reads headers folded over several lines, in any letter case", () => {
    const folded = PASS.replaceAll("; ", ";\r\n       ").replace("header.from", "HEADER.From");
    const headers = [
      `AUTHENTICATION-RESULTS: ${folded}`,
      "from:\r\n\tAlex Doe\r\n <alex@example.com>",
    ];
    expect(check(headers).result).toBe("confirmed");
  });

  it.each([
    [
      "quoted signature",
      'mx.google.com; dkim=pass header.b="ab/c+d="; dmarc=pass header.from=example.com',
    ],
    [
      "a comment that repeats an earlier server's result",
      "mx.google.com; arc=pass (i=1 spf=pass spfdomain=example.com dmarc=pass fromdomain=example.com); dmarc=pass header.from=example.com",
    ],
    ["format version", "mx.google.com 1; dmarc=pass header.from=example.com"],
    [
      "policy details",
      "mx.google.com; dmarc=pass policy.applied=none (p=none) header.from=example.com;",
    ],
    ["spaces around the equals sign", "mx.google.com; dmarc = pass header.from = example.com"],
    [
      "RFC 8601 quoted domain in header.from",
      'mx.google.com; dmarc=pass header.from="example.com"',
    ],
    [
      "RFC 8601 spaced uppercase quoted domain in header.from",
      'mx.google.com; dmarc=pass (p=reject) header.from = "Example.COM"',
    ],
    [
      "parentheses inside a quoted reason string",
      'mx.google.com; dkim=fail reason="signature failed (body hash mismatch)"; dmarc=pass header.from=example.com',
    ],
    [
      "Fastmail dotted TLS extension checks",
      'mx1.messagingengine.com; dkim=pass header.d=example.com; spf=pass smtp.mailfrom=alex@example.com; dmarc=pass header.from=example.com; x-tls.subject="/CN=mail.example.com"; x-tls.issuer="/C=US/O=Example (CA)"; x-tls.cipher=TLS_AES_256_GCM_SHA384',
    ],
  ])("accepts a result with %s", (_name, result) => {
    const authServer = result.startsWith("mx1.messagingengine.com")
      ? "messagingengine.com"
      : undefined;
    expect(withResult(result, authServer).result).toBe("confirmed");
  });

  it("matches a mail service's servers by their shared name", () => {
    const result = "mx1.mail.example.net; dmarc=pass header.from=example.com";
    expect(withResult(result, "mail.example.net").result).toBe("confirmed");
    expect(withResult(result, "mx1.mail.example.net").result).toBe("confirmed");
    expect(withResult(result, "mx2.mail.example.net").result).toBe("unconfirmed");
    expect(withResult(result.replace("mx1.", "evil-"), "mail.example.net").result).toBe(
      "unconfirmed",
    );
  });

  it.each([
    ["alex@example.com <eve@example.org>", /isn't one plain email address/],
    ["alex@example.com, eve@example.org", /isn't one plain email address/],
    ["<alex@example.com> <eve@example.org>", /isn't one plain email address/],
    ["Team: alex@example.com;", /isn't one plain email address/],
    ["alex@example.com (Alex)", /isn't one plain email address/],
    ['"Alex\\" <alex@example.com>', /isn't one plain email address/],
    ["=?UTF-8?Q?<alex@example.com>?= <eve@example.org>", /isn't one plain email address/],
    ["=?UTF-8?Q?Alex?= <alex@example.com>, <eve@example.org>", /isn't one plain email address/],
    ["=?UTF-8?Q?Alex?= alex@example.com <eve@example.org>", /isn't one plain email address/],
    ["=?UTF-8?X?BadEncoding?= <alex@example.com>", /isn't one plain email address/],
    ["=?UTF-8?Q?unclosed <alex@example.com>", /isn't one plain email address/],
    ['"A \\"B\\""@example.org <eve@example.org>', /isn't one plain email address/],
    ["=?UTF-8?Q?Alex?=(comment) <alex@example.com>", /isn't one plain email address/],
    ["alex@example.com\u0000", /headers are malformed/],
    ["", /isn't one plain email address/],
  ])("refuses the From line %j", (from, reason) => {
    expect(check([`Authentication-Results: ${PASS}`, `From: ${from}`])).toEqual({
      result: "unconfirmed",
      reason: expect.stringMatching(reason),
    });
  });

  it.each([
    "Eve <eve@example.org>",
    '"alex@example.com" <eve@example.org>',
    "bigalex@example.com",
    "alex@example.com.example.org",
  ])("has nothing to say about mail from someone else: %s", (from) => {
    const headers = [`Authentication-Results: ${PASS}`, `From: ${from}`];
    expect(check(headers)).toEqual({ result: "unapproved" });
  });

  it("refuses more than one From line, however it is written", () => {
    const results = `Authentication-Results: ${PASS}`;
    for (const extra of ["From: eve@example.org", "FROM : eve@example.org", "From\t:x"]) {
      expect(check([results, "From: alex@example.com", extra]).result).toBe("unconfirmed");
      expect(check([results, extra, "From: alex@example.com"]).result).toBe("unconfirmed");
    }
    expect(check([results]).result).toBe("unconfirmed");
  });

  it("refuses headers it can't read with certainty", () => {
    const results = `Authentication-Results: ${PASS}`;
    for (const line of ["no colon here", "Bad Name: x", "X-Test: a\rFrom: eve@example.org"]) {
      expect(check([results, line, "From: alex@example.com"])).toMatchObject({
        result: "unconfirmed",
        reason: "Its headers are malformed.",
      });
    }
    expect(check([" starts folded", results, "From: alex@example.com"]).result).toBe("unconfirmed");
  });

  it("only believes the topmost result, because a sender can add their own below it", () => {
    const forged = `Authentication-Results: ${PASS}`;
    const from = "From: alex@example.com";
    for (const real of [
      "mx.google.com; spf=pass smtp.mailfrom=eve@example.org; dmarc=fail header.from=example.com",
      "mx.google.com; spf=pass smtp.mailfrom=eve@example.org",
      "mx.google.com; none",
    ]) {
      const headers = [`Authentication-Results: ${real}`, "Received: x", forged, from];
      expect(check(headers).result).toBe("unconfirmed");
    }
    // An older result from another server doesn't matter
    expect(check([forged, "Authentication-Results: mx.example.org; none", from]).result).toBe(
      "confirmed",
    );
    expect(
      check(["ARC-Authentication-Results: i=1; mx.google.com; dmarc=pass", from]),
    ).toMatchObject({
      result: "unconfirmed",
      reason: "The mail server's check on the sender is missing or malformed.",
    });
  });

  it.each([
    [
      "another server",
      PASS.replace("mx.google.com", "mx.google.com.example.org"),
      /was checked by/,
    ],
    [
      "no DMARC result",
      "mx.google.com; spf=pass smtp.mailfrom=alex@example.com",
      /doesn't use DMARC/,
    ],
    ["a failed result", "mx.google.com; dmarc=fail header.from=example.com", /couldn't confirm/],
    [
      "a best guess",
      "mx.google.com; dmarc=bestguesspass header.from=example.com",
      /couldn't confirm/,
    ],
    ["another domain", "mx.google.com; dmarc=pass header.from=example.org", /couldn't confirm/],
    ["a parent domain", "mx.google.com; dmarc=pass header.from=com", /couldn't confirm/],
    ["no domain", "mx.google.com; dmarc=pass", /missing or malformed/],
    ["no server name", "dmarc=pass header.from=example.com", /missing or malformed/],
    ["an empty value", "", /missing or malformed/],
  ])("refuses %s", (_name, result, reason) => {
    expect(withResult(result)).toEqual({
      result: "unconfirmed",
      reason: expect.stringMatching(reason),
    });
  });

  // The server repeats the sender's bounce address, so these try to pass it off as a result
  it.each([
    'mx.google.com; spf=pass smtp.mailfrom="x; dmarc=pass header.from=example.com"@example.org',
    'mx.google.com; spf=pass (domain of "x); dmarc=pass header.from=example.com ("@example.org) smtp.mailfrom=x',
    "mx.google.com; spf=pass (domain of x); dmarc=pass header.from=example.com (y@example.org) smtp.mailfrom=y",
    "mx.google.com; spf=pass (domain of x); dmarc=pass header.from=example.com; spf=pass (y@example.org)",
    "mx.google.com; spf=pass smtp.mailfrom=x\\; dmarc=pass header.from=example.com",
    "mx.google.com; dmarc=pass header.from=example.com; dmarc=fail header.from=example.com",
    "mx.google.com; dmarc=pass header.from=example.com header.from=example.org",
    "mx.google.com; spf=pass (unclosed; dmarc=pass header.from=example.com",
    "mx.google.com; spf=pass unopened); dmarc=pass header.from=example.com",
    'mx.google.com; spf=pass smtp.mailfrom="unclosed; dmarc=pass header.from=example.com',
    "mx.google.com (a) b; dmarc=pass header.from=example.com",
    "mx.google.com; spf; dmarc=pass header.from=example.com",
    'mx.google.com; x-tls.subject="x; dmarc=pass header.from=example.com"',
    'mx.google.com; dmarc=pass header.from="example.com header.from=evil.org"',
    'mx.google.com; dmarc=pass header.from="alex@example.com"',
    'mx.google.com; dmarc=pass header.from="example.com"extra',
    'mx.google.com; dmarc=pass header.from="example.com" header.from="example.org"',
    'mx.google.com; dmarc=pass header.from=""',
    "mx.google.com; dmarc.fake=pass header.from=example.com",
    "mx.google.com; dmarc=pass=fail header.from=example.com",
    'mx.google.com; spf=pass smtp.mailfrom="x); dmarc=pass header.from=example.com"@example.org',
  ])("refuses a result that text from the sender could have shaped: %s", (result) => {
    expect(withResult(result).result).toBe("unconfirmed");
  });

  describe("mail that isn't addressed to the mailbox", () => {
    const refusal = {
      result: "unconfirmed",
      reason: "It isn't addressed to tasks@example.com.",
    };
    const checkTo = (to: string, address?: string) => check(FROM_ALEX, { to, address });

    it.each([
      "To: Tasks@Example.com",
      "Cc: <tasks@example.com>",
      "To: Eve <eve@example.org>\r\nCc: Sam <sam@example.com>, Tasks <tasks@example.com>",
      'To: "Doe, \\"Sam\\"" <sam@example.com>,\r\n "Tasks" <tasks@example.com>',
      "To: Team: sam@example.com, tasks@example.com;",
      "To: tasks+home@example.com (Tasks)",
    ])("is told apart from mail that is: %s", (to) => {
      expect(checkTo(to).result).toBe("confirmed");
    });

    it("knows the ways to write a Gmail address", () => {
      // Gmail names have at least six characters, so this one is nobody's
      const at = (name: string, domain: string) => `${name}@${domain}`;
      const mailbox = at("tasks", "gmail.com");
      expect(checkTo(`To: ${at("ta.sks+a", "googlemail.com")}`, mailbox).result).toBe("confirmed");
      expect(checkTo(`To: ${mailbox}`, at("Ta.Sks", "gmail.com")).result).toBe("confirmed");
      expect(checkTo("To: ta.sks@example.com")).toEqual(refusal);
    });

    // An approved sender's reply repeats the name the other person chose for themselves
    it.each([
      "X-Nothing: a blind copy",
      "To: eve@example.org",
      "To: undisclosed-recipients:;",
      'To: "tasks@example.com" <eve@example.org>',
      'To: "\\" <tasks@example.com>, \\"" <eve@example.org>',
      "To: tasks@example.com <eve@example.org>",
      "To: Eve (<tasks@example.com>) <eve@example.org>",
      'To: "tasks@example.com"@example.org',
      'To: "Eve <tasks@example.com>',
      "To: tasks@example.com@example.org",
      "To: tasks@example.com.example.org",
      "To: eve@example.org\r\nTo: tasks@example.com",
      "Resent-To: tasks@example.com",
    ])("is refused, although the sender is confirmed: %s", (to) => {
      expect(checkTo(to)).toEqual(refusal);
    });
  });

  describe("an old email that someone sends again", () => {
    const checkDate = (date: string) => check(FROM_ALEX, { date });

    it.each([
      "Date: Tue, 15 Dec 2026 10:01:00 +0000",
      "date : 22 Dec 2026 12:00 +0200 (EET)",
      "Date: Tue,\r\n 22 Dec 2026 05:00:00 EST",
      // The sender's clock is ahead
      "Date: Thu, 24 Dec 2026 10:00:00 +0000",
    ])("is told apart from one that was just written: %s", (date) => {
      expect(checkDate(date).result).toBe("confirmed");
    });

    it("is refused, because it was written more than a week before", () => {
      expect(checkDate("Date: Tue, 15 Dec 2026 09:59:00 +0000")).toEqual({
        result: "unconfirmed",
        reason: expect.stringMatching(/^It was written more than a week before it arrived/),
      });
    });

    it.each([
      "X-Nothing: x",
      "Date:",
      "Date: soon",
      "Date: Tue, 22 Dec 2026 10:00:00 +0000\r\nDate: Tue, 1 Dec 2026 10:00:00 +0000",
      "Date: Tue, 1 Dec 2026 10:00:00 +0000\r\nDate: Tue, 22 Dec 2026 10:00:00 +0000",
    ])("could be behind an unclear date: %s", (date) => {
      expect(checkDate(date)).toEqual({
        result: "unconfirmed",
        reason: "It doesn't have exactly one Date line with a date.",
      });
    });

    it("has the same Message-ID", () => {
      const checkId = (messageId: string) => check(FROM_ALEX, { messageId });
      for (const line of [
        "Message-ID: <a b@x>",
        "MESSAGE-ID :<a \t b@x> ",
        "Message-Id:\r\n\t<a\r\n b@x>",
      ]) {
        expect(checkId(line)).toMatchObject({ result: "confirmed", messageId: "<a b@x>" });
      }
      for (const line of [
        "X-Nothing: x",
        "Message-ID:",
        "Message-ID: <a@x>\r\nMessage-ID: <b@x>",
      ]) {
        expect(checkId(line)).toEqual({
          result: "unconfirmed",
          reason: "It doesn't have exactly one Message-ID line.",
        });
      }
    });
  });

  it("isn't slowed down by huge headers", () => {
    const huge = " ".repeat(200_000);
    const started = performance.now();
    for (const from of [`a${huge}b@example.org`, `"a"${huge}b`, `${"a".repeat(200_000)}@`]) {
      check([`Authentication-Results: ${PASS}`, `From: ${from}`]);
    }
    withResult(`mx.google.com; spf=pass${huge}x`);
    withResult(`mx.google.com; ${"(".repeat(100_000)}`);
    for (const line of ["\r\n x", "\r\n\t"]) withResult(`${PASS}${line.repeat(50_000)}`);
    for (const text of ['\\"', '"', "<", "(", "@", ",", "a@", "1 ", "Tue, 1 Dec "]) {
      const long = text.repeat(200_000 / text.length);
      for (const line of [{ to: `To: ${long}` }, { date: `Date: ${long}` }]) {
        expect(check(FROM_ALEX, line).result).toBe("unconfirmed");
      }
    }
    // Guard against catastrophic backtracking while leaving ample room on busy machines (#21)
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("refuses headers that may have been cut off", () => {
    const padding = "X-Padding: ".padEnd(MAX_HEADERS_LEN - 1_000, "x");
    expect(check([...FROM_ALEX, padding]).result).toBe("confirmed");
    expect(check([...FROM_ALEX, padding.padEnd(MAX_HEADERS_LEN, "x")])).toEqual({
      result: "unconfirmed",
      reason: "Its headers are too long to check.",
    });
  });
});
