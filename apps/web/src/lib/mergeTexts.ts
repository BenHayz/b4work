import { sharedParts } from "./sharedParts.ts";

/** Some lines of a text, by their place in it, and what someone put there instead. */
interface Edit {
  from: number;
  to: number;
  lines: string[];
  isMine: boolean;
}

/** Lines that both changed, each in their own way. */
export interface Clash {
  mine: string;
  theirs: string;
}

export interface MergedTexts {
  text: string;
  /** Only a person can say what is right here. The text has the lines of the `winner`. */
  clashes: Clash[];
}

function findEdits(before: readonly string[], text: string, isMine: boolean): Edit[] {
  const after = text.split("\n");
  const edits: Edit[] = [];
  let i = 0;
  let j = 0;
  const { pairs } = sharedParts(before, after);
  for (const [nextI, nextJ] of [...pairs, [before.length, after.length] as const]) {
    if (nextI > i || nextJ > j) {
      edits.push({ from: i, to: nextI, lines: after.slice(j, nextJ), isMine });
    }
    i = nextI + 1;
    j = nextJ + 1;
  }
  return edits;
}

/** The lines between two places, after these edits. */
function applyEdits(
  lines: readonly string[],
  edits: readonly Edit[],
  from = 0,
  to = lines.length,
): string[] {
  const parts: (readonly string[])[] = [];
  let at = from;
  for (const edit of edits) {
    parts.push(lines.slice(at, edit.from), edit.lines);
    at = edit.to;
  }
  return [...parts, lines.slice(at, to)].flat();
}

const isBlank = (line = "") => line.trim() === "";

/**
 * Brings two changes of the same text together, line by line. When both added something at the same
 * place, `mine` comes first.
 */
export function mergeTexts(
  base: string,
  mine: string,
  theirs: string,
  winner: "mine" | "theirs" = "mine",
): MergedTexts {
  if (mine === theirs || theirs === base) return { text: mine, clashes: [] };
  if (mine === base) return { text: theirs, clashes: [] };

  const lines = base.split("\n");
  const edits = [...findEdits(lines, mine, true), ...findEdits(lines, theirs, false)].sort(
    (a, b) => a.from - b.from || a.to - b.to,
  );
  const places: { from: number; to: number; edits: Edit[] }[] = [];
  for (const edit of edits) {
    const last = places.at(-1);
    const isSamePlace = last?.from === edit.from && last.to === edit.to;
    if (last && (isSamePlace || edit.from < last.to)) {
      last.to = Math.max(last.to, edit.to);
      last.edits.push(edit);
    } else {
      places.push({ from: edit.from, to: edit.to, edits: [edit] });
    }
  }

  const clashes: Clash[] = [];
  const merged = places.map(({ from, to, edits }): Edit => {
    const change = (added: string[]): Edit => ({ from, to, lines: added, isMine: true });
    const [my, their] = [true, false].map((isMine) => {
      const own = edits.filter((edit) => edit.isMine === isMine);
      return own.length > 0 ? applyEdits(lines, own, from, to) : null;
    });
    if (!my || !their) return change(my ?? their ?? []);
    if (my.join("\n") === their.join("\n")) return change(my);
    if (lines.slice(from, to).every(isBlank)) {
      // Nobody changed what the other wrote: both added something, maybe on an empty line
      const needsLine = from < to && !isBlank(my.at(-1)) && !isBlank(their[0]);
      return change([...my, ...(needsLine ? [""] : []), ...their]);
    }
    clashes.push({ mine: my.join("\n"), theirs: their.join("\n") });
    return change(winner === "mine" ? my : their);
  });
  return { text: applyEdits(lines, merged).join("\n"), clashes };
}
