import { describe, expect, it } from "vitest";
import { mergeTexts } from "../lib/mergeTexts.ts";
import { Dice } from "./randomPages.ts";

const PLAN = `# Moving house

Pack the kitchen last.

- [ ] Find boxes
- [ ] Call the movers
- [ ] Hand over the keys`;

/** The text, when nobody has to be asked. */
function merge(base: string, mine: string, theirs: string): string {
  const { text, clashes } = mergeTexts(base, mine, theirs);
  expect(clashes).toEqual([]);
  return text;
}

describe("mergeTexts", () => {
  it("takes the text of whoever changed something", () => {
    expect(merge(PLAN, PLAN, "New")).toBe("New");
    expect(merge(PLAN, "New", PLAN)).toBe("New");
    expect(merge(PLAN, "New", "New")).toBe("New");
  });

  it("keeps changes in different lines, also in lines next to each other", () => {
    const mine = PLAN.replace("Find boxes", "Find twenty boxes").replace("last", "first");
    const theirs = PLAN.replace("- [ ] Call", "- [x] Call");
    const both = mine.replace("- [ ] Call", "- [x] Call");
    expect(merge(PLAN, mine, theirs)).toBe(both);
    expect(merge(PLAN, theirs, mine)).toBe(both);
  });

  it("keeps what both added, and puts mine first at the same place", () => {
    expect(merge(PLAN, `${PLAN}\n- [ ] Say goodbye`, `${PLAN}\n- [ ] Clean up`)).toBe(
      `${PLAN}\n- [ ] Say goodbye\n- [ ] Clean up`,
    );
    expect(merge("Monday", "Monday\n\nSlept well", "Monday\n\nFixed the menu")).toBe(
      "Monday\n\nSlept well\n\nFixed the menu",
    );
    expect(merge(PLAN, `${PLAN}, at noon`, `${PLAN}\n\nFixed the menu`)).toBe(
      `${PLAN}, at noon\n\nFixed the menu`,
    );
  });

  it("keeps what both wrote into an empty line", () => {
    expect(merge("", "Slept well", "Fixed the menu")).toBe("Slept well\n\nFixed the menu");
    expect(merge("Monday\n\n", "Monday\n\nSlept well", "Monday\n\nFixed the menu")).toBe(
      "Monday\n\nSlept well\n\nFixed the menu",
    );
    const days = (...between: string[]) => ["Monday", ...between, "Tuesday"].join("\n");
    expect(merge(days("", "", ""), days("Slept well"), days("", "Ran", ""))).toBe(
      days("Slept well", "", "Ran", ""),
    );
  });

  it("adds only once what both did", () => {
    const mine = `${PLAN.replace("- [ ] Call", "- [x] Call")}\n- [ ] Clean up`;
    const theirs = `Soon!\n\n${mine}`;
    expect(merge(PLAN, mine, theirs)).toBe(theirs);
    expect(merge(PLAN, theirs, mine)).toBe(theirs);
  });

  it("leaves lines that both changed to a person, and brings the rest together", () => {
    const mine = PLAN.replace("kitchen last", "kitchen first").replace("Find", "Buy");
    const theirs = PLAN.replace("the kitchen last", "plates on Friday").replace("keys", "key");
    const clashes = [{ mine: "Pack the kitchen first.", theirs: "Pack plates on Friday." }];
    const both = PLAN.replace("Find", "Buy").replace("keys", "key");
    expect(mergeTexts(PLAN, mine, theirs)).toEqual({
      text: both.replace("kitchen last", "kitchen first"),
      clashes,
    });
    expect(mergeTexts(PLAN, mine, theirs, "theirs")).toEqual({
      text: both.replace("the kitchen last", "plates on Friday"),
      clashes,
    });
    // Also when one of them removed the line, or changed the lines around it as well
    expect(mergeTexts(PLAN, mine, PLAN.replace("Pack the kitchen last.\n\n", "")).clashes).toEqual([
      { mine: "Pack the kitchen first.\n", theirs: "" },
    ]);
    expect(mergeTexts("One\nTwo\nThree", "One\n2\nThree", "All new").clashes).toEqual([
      { mine: "One\n2\nThree", theirs: "All new" },
    ]);
  });

  it("never loses what someone wrote", () => {
    const dice = new Dice(7);
    const count = (text: string, words: string) => text.split(words).length - 1;
    let clashed = 0;
    for (let round = 0; round < 3_000; round += 1) {
      const lines = dice.times(1, 12, (i) =>
        dice.chance(30) ? "" : `Line${dice.chance(20) ? "" : ` ${i}`}`,
      );
      // Everyone changes, removes or adds to some lines, and never the same ones
      const owners = lines.map(() => dice.pick(["me", "them", null]));
      const change = (who: "me" | "them") =>
        lines
          .flatMap((line, i) => {
            if (owners[i] !== who) return [line];
            return [[`${line} by ${who}`], [], [line, `New by ${who}`]][i % 3] as string[];
          })
          .join("\n");
      const base = lines.join("\n");
      const mine = change("me");
      const theirs = change("them");
      const { text, clashes } = mergeTexts(base, mine, theirs);
      const other = mergeTexts(base, mine, theirs, "theirs");
      expect(other.clashes).toEqual(clashes);
      expect(mergeTexts(base, theirs, mine).clashes).toHaveLength(clashes.length);
      const lost = (whose: "mine" | "theirs", words: string) =>
        clashes.reduce((sum, clash) => sum + count(clash[whose], words), 0);
      expect(count(text, "by me")).toBe(count(mine, "by me"));
      expect(count(text, "by them")).toBe(count(theirs, "by them") - lost("theirs", "by them"));
      expect(count(other.text, "by them")).toBe(count(theirs, "by them"));
      expect(count(other.text, "by me")).toBe(count(mine, "by me") - lost("mine", "by me"));
      if (clashes.length > 0) clashed += 1;
    }
    expect(clashed).toBeLessThan(150);
  });
});
