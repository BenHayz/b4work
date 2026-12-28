import { Tokenizer, type TokenizerObject, type Tokens } from "marked";

export interface EmStrongGuardOptions {
  /** Accumulated unmatched emphasis scan work before the guard kicks in. */
  maxUnmatchedWork?: number;
  /**
   * `"plain"` stops scanning emphasis after the limit so remaining delimiters render as plain text.
   * `"throw"` raises a `RangeError` so callers like the rich editor can fall back to raw Markdown.
   */
  onLimitExceeded?: "plain" | "throw";
}

const DEFAULT_MAX_UNMATCHED_WORK = 250_000;
const defaultEmStrong = Tokenizer.prototype.emStrong;

function runGuardedEmStrong(
  tokenizer: Tokenizer,
  src: string,
  maskedSrc: string,
  prevChar: string,
  state: { unmatchedWork: number; maxUnmatchedWork: number; onLimitExceeded: "plain" | "throw" },
): Tokens.Em | Tokens.Strong | undefined {
  const first = src[0];
  if (first !== "*" && first !== "_") return undefined;
  if (first === "_" && prevChar && tokenizer.rules.other.unicodeAlphaNumeric.test(prevChar)) {
    return undefined;
  }
  const second = src[1];
  if (second === " " || second === "\t" || second === "\n" || second === "\r") {
    return defaultEmStrong.call(tokenizer, src, maskedSrc, prevChar);
  }
  if (state.unmatchedWork > state.maxUnmatchedWork) {
    if (state.onLimitExceeded === "throw") {
      throw new RangeError("Text is too complex to format");
    }
    return undefined;
  }
  const token = defaultEmStrong.call(tokenizer, src, maskedSrc, prevChar);
  if (!token) {
    state.unmatchedWork += src.length;
  }
  return token;
}

/**
 * Tokenizer subclass for `new Lexer({ tokenizer })` that bounds quadratic emphasis scanning
 * (such as `_a*` repeated tens of thousands of times).
 */
export class GuardedTokenizer extends Tokenizer {
  private readonly guardState: {
    unmatchedWork: number;
    maxUnmatchedWork: number;
    onLimitExceeded: "plain" | "throw";
  };

  constructor(options: EmStrongGuardOptions = {}) {
    super();
    this.guardState = {
      unmatchedWork: 0,
      maxUnmatchedWork: options.maxUnmatchedWork ?? DEFAULT_MAX_UNMATCHED_WORK,
      onLimitExceeded: options.onLimitExceeded ?? "plain",
    };
  }

  override emStrong(
    src: string,
    maskedSrc: string,
    prevChar = "",
  ): Tokens.Em | Tokens.Strong | undefined {
    return runGuardedEmStrong(this, src, maskedSrc, prevChar, this.guardState);
  }
}

/**
 * Plain tokenizer override object for `new Marked({ tokenizer })` with the same emphasis guard.
 */
export function createGuardedEmStrongTokenizer(
  options: EmStrongGuardOptions = {},
): TokenizerObject {
  const state = {
    unmatchedWork: 0,
    maxUnmatchedWork: options.maxUnmatchedWork ?? DEFAULT_MAX_UNMATCHED_WORK,
    onLimitExceeded: options.onLimitExceeded ?? "plain",
  };
  return {
    emStrong(src: string, maskedSrc: string, prevChar = "") {
      return runGuardedEmStrong(this as unknown as Tokenizer, src, maskedSrc, prevChar, state);
    },
  };
}
