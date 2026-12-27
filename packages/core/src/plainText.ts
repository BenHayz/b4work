/**
 * Pages, notes and comments are shown as Markdown, but emails and titles are plain text. Escapes what
 * Markdown takes for formatting, because that would drop or change what someone wrote: "5*4*3" would
 * read "543", and answers to questions 1 and 3 would be numbered 1 and 2.
 */
export function toMarkdown(text: string): string {
  let isCode = false;
  let followsEmptyLine = true;
  return text
    .split("\n")
    .map((line) => {
      // Markdown shows an indented block as it is, backslashes included
      isCode = (isCode || followsEmptyLine) && /^(?: {4}| {0,3}\t)/.test(line);
      followsEmptyLine = line === "";
      return isCode ? line : escapeLine(line);
    })
    .join("\n");
}

/**
 * What becomes a link by itself: an address in angle brackets, a web address up to the next space,
 * and a simple one that starts with "www." A backslash in it would become part of the link.
 */
const ADDRESS =
  /(<(?:(?:https?|ftp):\/\/[^\s<>]+|[\w.+-]+@[\w.-]+)>|(?<![a-z])(?:https?|ftp):\/\/[a-z\d-][^\s<>]*|(?<![^\s(])www\.[a-z\d./-]*[a-z\d/](?=[.,:;!?)]*(?:\s|$)))/i;

/** What Markdown could take for formatting, because it may end the link before the next space. */
const HAS_MARKS = /[*~`[\\]|_(?![a-z\d_])|&#?\w+;/i;

function escapeLine(line: string): string {
  const text = line.trimStart();
  const escaped = text
    .split(ADDRESS)
    .map((part, i, parts) => {
      if (i % 2 === 0) return escapeInline(part);
      if (part.startsWith("<") || /^www/i.test(part)) return part;
      const endsAtSpace = /^(?:\s|$)/.test(parts[i + 1] ?? "");
      // Angle brackets make all of the address the link, and nothing after it
      return endsAtSpace && !HAS_MARKS.test(part) ? part : `<${part}>`;
    })
    .join("")
    // Headings, quotes, lists, and rows such as "---" that change the line before them
    .replace(/^(?=#{1,6}(?:\s|$)|>|[-+](?:\s|$)|[-=:|\s]+$)/, "\\")
    .replace(/^(\d{1,9})(?=[.)](?:\s|$))/, "$1\\");
  return line.slice(0, line.length - text.length) + escaped;
}

function escapeInline(text: string): string {
  return (
    text
      .replace(/\\(?=[!-/:-@[-`{-~]|$)/g, "\\\\")
      // "[" can start a link whose text hides where it goes, or a line that isn't shown at all
      .replace(/[*~`[]/g, "\\$&")
      // Not inside a word, as in file_name.pdf
      .replace(/(?<![\p{L}\p{N}_])_+|(?<!_)_+(?![\p{L}\p{N}_])/gu, (run) =>
        run.replaceAll("_", "\\_"),
      )
      // Tags and comments
      .replace(/<(?=[a-z/!?])/gi, "\\<")
      .replace(/&(?=#?\w+;)/g, "\\&")
      // Not a link, because that would take in the backslashes after it
      .replace(/www(?=\.[a-z\d-])/gi, "$&\\")
  );
}
