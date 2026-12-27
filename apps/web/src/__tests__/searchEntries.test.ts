import { afterEach, describe, expect, it } from "vitest";
import { listPlaces } from "../lib/places.ts";
import { readRecentlyOpened, rememberOpened } from "../lib/recentlyOpened.ts";
import { type Entry, pickByName, pickByWords, withoutRepeats } from "../shell/search/entries.ts";
import { makeBootstrap, makeSpace } from "./fixtures.tsx";

const entry = (kind: Entry["kind"], name: string, more: Partial<Entry> = {}): Entry => ({
  id: `${kind}:${name}`,
  kind,
  name,
  icon: null,
  run: () => {},
  ...more,
});
const names = (entries: Entry[]) => entries.map(({ name }) => name);

describe("what the search window offers for a name", () => {
  const ENTRIES = [
    entry("action", "Add an item"),
    entry("action", "Add a page"),
    entry("thing", "Pages for the printer"),
    entry("place", "Pages"),
    entry("place", "Old pages"),
    entry("place", "Pages", { id: "tab", detail: "Garden", isMinor: true }),
  ];

  it("starts with what is called exactly like that, and then with places", () => {
    expect(names(pickByName(ENTRIES, "pages"))).toEqual([
      "Pages",
      "Pages for the printer",
      "Old pages",
    ]);
    expect(names(pickByName(ENTRIES, "pages pri"))).toEqual(["Pages for the printer"]);
    expect(pickByName(ENTRIES, "  ")).toEqual([]);
  });

  it("only offers to do something when its name starts like that", () => {
    expect(names(pickByName(ENTRIES, "ad"))).toEqual(["Add an item", "Add a page"]);
    expect(names(pickByName(ENTRIES, "page"))).not.toContain("Add a page");
    // One letter says too little about what someone wants to change
    expect(pickByName(ENTRIES, "a")).toEqual([]);
  });

  it("stays short", () => {
    const many = Array.from({ length: 9 }, (_, number) => entry("place", `Garden ${number}`));
    expect(pickByName(many, "garden")).toHaveLength(4);
    expect(pickByWords(many, "garden")).toHaveLength(6);
  });

  it("finds the rest by other words, the many alike ones last", () => {
    const entries = [
      entry("place", "Board", { id: "tab:1", detail: "Garden", isMinor: true }),
      entry("place", "Garden", { words: "space project" }),
      entry("place", "Backups", { detail: "Settings", words: "restore copy" }),
      entry("place", "Settings", { words: "preferences" }),
    ];
    expect(names(pickByWords(entries, "restore"))).toEqual(["Backups"]);
    expect(names(pickByWords(entries, "settings"))).toEqual(["Settings", "Backups"]);
    // The name of a Space doesn't bring up everything in it
    expect(names(pickByWords(entries, "garden"))).toEqual(["Garden"]);
    expect(names(pickByWords(entries, "garden board"))).toEqual(["Board"]);
    expect(pickByWords(entries, "b")).toEqual([]);
  });

  it("has everything only once, where it comes first", () => {
    const [first, second] = [entry("place", "Pages"), entry("place", "Views")];
    expect(withoutRepeats([first, second, first])).toEqual([first, second]);
    expect(withoutRepeats([first, second], [first])).toEqual([second]);
  });
});

describe("the places", () => {
  const spaces = Array.from({ length: 11 }, (_, number) => makeSpace(`s${number}`, `S${number}`));
  const places = listPlaces(makeBootstrap({ spaces }));

  it("have ids and keys of their own", () => {
    const ids = places.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    const keys = places.flatMap(({ key }) => key ?? []);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("can all be reached with the keyboard when they are in the sidebar", () => {
    const withoutKey = places.filter(({ sidebar, key }) => sidebar && !key);
    // There are only nine digits
    expect(withoutKey.map(({ name }) => name)).toEqual(["S9", "S10"]);
  });
});

describe("what was open last", () => {
  afterEach(() => localStorage.clear());

  it("comes first, only once, and not forever", () => {
    for (let number = 1; number <= 25; number += 1) rememberOpened(`item-${number}`);
    rememberOpened("item-20");
    const recent = readRecentlyOpened();
    expect(recent).toHaveLength(20);
    expect(recent.slice(0, 3)).toEqual(["item-20", "item-25", "item-24"]);
  });

  it("starts over when the browser kept something else", () => {
    for (const broken of ["{", '{"a":1}', "[1,2]"]) {
      localStorage.setItem("b4work-recent", broken);
      expect(readRecentlyOpened()).toEqual([]);
    }
  });
});
