import { describe, expect, it } from "vitest";
import { findWords, fitOf, foldText, hasWords, searchWords, splitAtWords } from "../searchWords.ts";

describe("the words of a search", () => {
  it("takes them apart, without capitals, accents and signs", () => {
    expect(searchWords("  Café, follow-up & CAFE ")).toEqual(["cafe", "follow", "up"]);
    expect(searchWords("한국 Über 2027")).toEqual(["한국", "uber", "2027"]);
    expect(searchWords("!?")).toEqual([]);
  });

  it("keeps every sign in its place", () => {
    for (const text of ["Crème brûlée", "한국어 텍스트", "Ærø & Łódź", "İstanbul"]) {
      expect(foldText(text)).toHaveLength(text.length);
    }
  });
});

describe("words in a text", () => {
  it("finds the ones that begin with what was typed", () => {
    const text = "Send the Invoice, then invoicing: no voice";
    expect(findWords(text, ["invoi"]).map(({ from, to }) => text.slice(from, to))).toEqual([
      "Invoice",
      "invoicing",
    ]);
  });

  it("knows which of them a word belongs to when several fit", () => {
    const words = searchWords("in invoice");
    expect(findWords("Invoice in May", words).map(({ word }) => word)).toEqual(["invoice", "in"]);
    expect(hasWords("Invoice of May", words)).toBe(true);
    expect(hasWords("In May", words)).toBe(false);
  });

  it("finds accents however they are written", () => {
    const decomposed = "Cre\u0300me bru\u0302le\u0301e";
    expect(splitAtWords(decomposed, ["brulee"])).toEqual([
      { text: "Cre\u0300me ", isFound: false },
      { text: "bru\u0302le\u0301e", isFound: true },
    ]);
    expect(findWords("Crème", ["creme"])).toEqual([{ word: "creme", from: 0, to: 5 }]);
  });

  it("splits a text without losing any of it", () => {
    const text = "Paint, paint and more PAINT.";
    const parts = splitAtWords(text, searchWords("paint more"));
    expect(parts.map((part) => part.text).join("")).toBe(text);
    expect(parts.filter((part) => part.isFound).map((part) => part.text)).toEqual([
      "Paint",
      "paint",
      "more",
      "PAINT",
    ]);
    expect(splitAtWords("Nothing", ["paint"])).toEqual([{ text: "Nothing", isFound: false }]);
    expect(splitAtWords("", ["paint"])).toEqual([]);
  });
});

it("tells how well a title fits a search", () => {
  const fits = ["Paint", " PÁINT ", "Paint the door", "The door needs paint", "Repaint it"].map(
    (title) => fitOf(title, "paint"),
  );
  expect(fits).toEqual([0, 0, 1, 2, 3]);
  expect(fitOf("Paint the door", "door  pai")).toBe(2);
  expect(fitOf("Paint the door", "Paint  the d")).toBe(1);
});
