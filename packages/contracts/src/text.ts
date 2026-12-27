/**
 * Characters that show nothing or reorder what's shown, so an agent would read what the user can't
 * see. Keeps the joiners and variation selectors that emoji and some scripts need.
 */
const INVISIBLE =
  /(?!\u200c|\u200d|\ufe0e|\ufe0f)[\p{Default_Ignorable_Code_Point}\p{Bidi_Control}]/gu;

const ESC = "\\u001b";
const ST = "(?:\\u001b\\\\|\\u009c)";

/**
 * ECMA-48 / VT100 / xterm escape sequences (OSC, DCS/SOS/PM/APC, CSI, and 2-byte ESC sequences),
 * including single-byte 8-bit C1 introducers (`\x9b`, `\x9d`, `\x90`, `\x98`, `\x9e`, `\x9f`).
 * Bounded to a single line so an unterminated sequence never swallows subsequent lines.
 */
const TERMINAL_ESCAPE = new RegExp(
  [
    // OSC (hyperlinks, clipboard, window title): ESC ] or C1 0x9D ... BEL / ST
    `(?:${ESC}\\]|\\u009d)[^\\u0007\\u001b\\u009c\\n]*(?:\\u0007|${ST})?`,
    // DCS / SOS / PM / APC strings: ESC P/X/^/_ or C1 0x90/0x98/0x9E/0x9F ... ST
    `(?:${ESC}[PX^_]|[\\u0090\\u0098\\u009e\\u009f])[^\\u001b\\u009c\\n]*${ST}?`,
    // CSI: ESC [ or C1 0x9B + parameter bytes + intermediate bytes + final byte
    `(?:${ESC}\\[|\\u009b)[\\x30-\\x3f]*[\\x20-\\x2f]*[\\x40-\\x7e]`,
    // Other 2-byte / nF ESC sequences (e.g. RIS, charset switches)
    `${ESC}[\\x20-\\x2f]*[\\x30-\\x7e]`,
  ].join("|"),
  "g",
);

/** One line of text, without characters that could disturb a terminal or reorder what's shown. */
export function cleanLine(value: string): string {
  return value
    .replace(INVISIBLE, "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim();
}

/**
 * Multi-line text without invisible, text-reordering or control characters. Keeps newlines and
 * tabs, and keeps the joiners and variation selectors that emoji and some scripts need.
 */
export function cleanText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[^\P{Cc}\n\t]/gu, "")
    .replace(INVISIBLE, "");
}

/**
 * Strips ANSI/terminal escape sequences (CSI, OSC, DCS, C1 controls), other control characters
 * (including bare CR), and invisible/bidi characters before writing human-readable text to a
 * terminal. Preserves newlines (`\n`), tabs (`\t`), and emoji/script joiners.
 */
export function stripTerminalControlChars(value: string): string {
  return value
    .replace(/\r\n/g, "\n")
    .replace(TERMINAL_ESCAPE, "")
    .replace(/[^\P{Cc}\n\t]/gu, "")
    .replace(INVISIBLE, "");
}
