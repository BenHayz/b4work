/**
 * Variable-length lexicographical fractional indexing over base-62 digits
 * ("0".."9", "A".."Z", "a".."z").
 *
 * Each key has an integer part followed by an optional fractional part (which never ends in "0"):
 * - Non-negative integers use lowercase length prefixes:
 *     "a0".."az" (1 digit, 62 keys),
 *     "b00".."bzz" (2 digits, 3,844 keys),
 *     "c000".."czzz" (3 digits, 238,328 keys), ...
 * - Negative integers use uppercase length prefixes (so prepending stays short too):
 *     "Zz".."Z0" (1 digit),
 *     "Yzz".."Y00" (2 digits), ...
 *
 * All legacy B4Work keys ("aV", "a0V", "az...", etc.) are valid keys with prefix "a"
 * and sort strictly before "b00".
 */

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE = DIGITS.length; // 62
const MIN_CHAR = DIGITS[0] as string; // "0"
const MAX_CHAR = DIGITS[BASE - 1] as string; // "z"
const MID_CHAR = DIGITS[Math.floor(BASE / 2)] as string; // "V"
const DEFAULT_KEY = `a${MID_CHAR}`; // "aV"

const UPPER_A = "A".charCodeAt(0);
const UPPER_Z = "Z".charCodeAt(0);
const LOWER_A = "a".charCodeAt(0);
const LOWER_Z = "z".charCodeAt(0);

const SMALLEST_INTEGER = `A${MIN_CHAR.repeat(26)}`;

export const MAX_ORDER_KEY_LENGTH = 1024;
const ORDER_KEY_RE = /^[0-9A-Za-z]+$/;

function charIndex(ch: string): number {
  const idx = DIGITS.indexOf(ch);
  if (idx === -1) {
    throw new Error(`Invalid order key character: ${ch}`);
  }
  return idx;
}

function validateDigits(str: string): void {
  for (let i = 0; i < str.length; i += 1) {
    charIndex(str[i] as string);
  }
}

function integerDigitsLength(head: string): number {
  const code = head.charCodeAt(0);
  if (code >= LOWER_A && code <= LOWER_Z) {
    return code - LOWER_A + 1;
  }
  if (code >= UPPER_A && code <= UPPER_Z) {
    return UPPER_Z - code + 1;
  }
  return -1;
}

function parseStandardKey(key: string): { intPart: string; fracPart: string } | null {
  if (key.length < 2) return null;
  const digitLen = integerDigitsLength(key[0] as string);
  if (digitLen < 1) return null;
  const intLen = 1 + digitLen;
  if (key.length < intLen) return null;
  const intPart = key.slice(0, intLen);
  const fracPart = key.slice(intLen);
  if (fracPart.length > 0 && fracPart[fracPart.length - 1] === MIN_CHAR) {
    return null;
  }
  if (intPart === SMALLEST_INTEGER && fracPart.length === 0) {
    return null;
  }
  return { intPart, fracPart };
}

/**
 * Whether `key` is a valid variable-length fractional-index order key:
 * - 1..1024 base-62 digits (`0-9`, `A-Z`, `a-z`)
 * - conforms to the length-prefixed integer + optional fractional grammar
 *   (accepts valid integer keys like `"a0"`, `"b00"`, `"Z0"`, `"Y00"`, while rejecting
 *   all-zero keys like `"0"`, trailing-zero fractional keys like `"a10"` / `"b000"`,
 *   truncated prefixes like `"a"` / `"b0"`, and the open lower sentinel `A000...0`).
 *
 * Any two keys `a < b` that pass `isValidOrderKey` are guaranteed to admit a midpoint
 * under `generateOrderKeyBetween(a, b)`, `(null, a)`, and `(b, null)`.
 */
export function isValidOrderKey(key: string): boolean {
  if (key.length === 0 || key.length > MAX_ORDER_KEY_LENGTH) return false;
  if (!ORDER_KEY_RE.test(key)) return false;
  return parseStandardKey(key) !== null;
}

function incrementInteger(intPart: string): string | null {
  const head = intPart[0] as string;
  const digs = intPart.slice(1).split("");
  let carry = true;
  for (let i = digs.length - 1; carry && i >= 0; i -= 1) {
    const next = charIndex(digs[i] as string) + 1;
    if (next === BASE) {
      digs[i] = MIN_CHAR;
    } else {
      digs[i] = DIGITS[next] as string;
      carry = false;
    }
  }
  if (!carry) {
    return head + digs.join("");
  }
  if (head === "Z") {
    return `a${MIN_CHAR}`;
  }
  if (head === "z") {
    return null;
  }
  const nextHead = String.fromCharCode(head.charCodeAt(0) + 1);
  if (head.charCodeAt(0) >= LOWER_A) {
    digs.push(MIN_CHAR);
  } else {
    digs.pop();
  }
  return nextHead + digs.join("");
}

function decrementInteger(intPart: string): string | null {
  const head = intPart[0] as string;
  const digs = intPart.slice(1).split("");
  let borrow = true;
  for (let i = digs.length - 1; borrow && i >= 0; i -= 1) {
    const prev = charIndex(digs[i] as string) - 1;
    if (prev === -1) {
      digs[i] = MAX_CHAR;
    } else {
      digs[i] = DIGITS[prev] as string;
      borrow = false;
    }
  }
  if (!borrow) {
    return head + digs.join("");
  }
  if (head === "a") {
    return `Z${MAX_CHAR}`;
  }
  if (head === "A") {
    return null;
  }
  const prevHead = String.fromCharCode(head.charCodeAt(0) - 1);
  if (head.charCodeAt(0) > LOWER_A) {
    digs.pop();
  } else {
    digs.push(MAX_CHAR);
  }
  return prevHead + digs.join("");
}

function midpointDigits(a: string, b: string): string {
  // Find midpoint between digit strings a and b where a < b (empty b = upper infinity).
  let i = 0;
  const out: string[] = [];

  while (true) {
    if (b !== "" && i >= a.length && i >= b.length) {
      throw new Error(`No order key exists between "${a}" and "${b}"`);
    }

    const aIdx = i < a.length ? charIndex(a[i] as string) : 0;
    const bIdx = b === "" ? BASE : i < b.length ? charIndex(b[i] as string) : 0;

    if (aIdx === bIdx) {
      out.push(DIGITS[aIdx] as string);
      i += 1;
      continue;
    }

    const diff = bIdx - aIdx;
    if (diff > 1) {
      const mid = aIdx + Math.floor(diff / 2);
      out.push(DIGITS[mid] as string);
      return out.join("");
    }

    if (diff < 0) {
      throw new Error(`No order key exists between "${a}" and "${b}"`);
    }

    // Adjacent digits (bIdx === aIdx + 1): keep a's digit and find midpoint strictly > a's remainder
    out.push(DIGITS[aIdx] as string);
    i += 1;
    while (true) {
      const nextA = i < a.length ? charIndex(a[i] as string) : 0;
      if (nextA < BASE - 1) {
        const mid = nextA + Math.ceil((BASE - nextA) / 2);
        // Ensure non-zero trailing digit and < BASE
        const safeMid = mid >= BASE ? BASE - 1 : mid;
        out.push(DIGITS[safeMid] as string);
        return out.join("");
      }
      out.push(MAX_CHAR);
      i += 1;
    }
  }
}

export function generateOrderKeyBetween(prev: string | null, next: string | null): string {
  if (prev !== null) {
    if (prev.length === 0) throw new Error("Invalid empty order key");
    validateDigits(prev);
  }
  if (next !== null) {
    if (next.length === 0) throw new Error("Invalid empty order key");
    validateDigits(next);
  }
  if (prev !== null && next !== null && prev >= next) {
    throw new Error(`Invalid order bounds: "${prev}" must be < "${next}"`);
  }

  if (prev === null && next === null) {
    return DEFAULT_KEY;
  }

  const parsedPrev = prev !== null ? parseStandardKey(prev) : null;
  const parsedNext = next !== null ? parseStandardKey(next) : null;

  if (prev === null && next !== null) {
    if (parsedNext) {
      const { intPart, fracPart } = parsedNext;
      if (intPart === SMALLEST_INTEGER) {
        return intPart + midpointDigits("", fracPart);
      }
      if (fracPart.length > 0) {
        return intPart;
      }
      const dec = decrementInteger(intPart);
      if (dec === null || dec === SMALLEST_INTEGER) {
        return `${SMALLEST_INTEGER}${MID_CHAR}`;
      }
      return dec;
    }
    if (DEFAULT_KEY < next) return DEFAULT_KEY;
    if (`a${MIN_CHAR}` < next) return `a${MIN_CHAR}`;
    return midpointDigits("", next);
  }

  if (next === null && prev !== null) {
    if (parsedPrev) {
      const { intPart, fracPart } = parsedPrev;
      const inc = incrementInteger(intPart);
      if (inc !== null) {
        return inc;
      }
      return intPart + midpointDigits(fracPart, "");
    }
    const digitLen = integerDigitsLength(prev[0] as string);
    if (digitLen >= 1 && prev.length < 1 + digitLen) {
      const padded = prev + MIN_CHAR.repeat(1 + digitLen - prev.length);
      return padded === SMALLEST_INTEGER ? `${SMALLEST_INTEGER}${MID_CHAR}` : padded;
    }
    return `${prev}${MID_CHAR}`;
  }

  // Both prev and next are non-null here
  const a = prev as string;
  const b = next as string;

  if (parsedPrev && parsedNext) {
    const { intPart: aInt, fracPart: aFrac } = parsedPrev;
    const { intPart: bInt, fracPart: bFrac } = parsedNext;

    if (aInt === bInt) {
      return aInt + midpointDigits(aFrac, bFrac);
    }

    const nextInt = incrementInteger(aInt);
    if (nextInt !== null && nextInt < b) {
      return nextInt;
    }

    return aInt + midpointDigits(aFrac, "");
  }

  if (parsedPrev) {
    const nextInt = incrementInteger(parsedPrev.intPart);
    if (nextInt !== null && nextInt < b) {
      return nextInt;
    }
  }

  return midpointDigits(a, b);
}

export function generateOrderKeysBetween(
  prev: string | null,
  next: string | null,
  count: number,
): string[] {
  if (count <= 0) return [];
  if (count === 1) return [generateOrderKeyBetween(prev, next)];

  if (next === null) {
    const keys: string[] = [];
    let cursor = prev;
    for (let i = 0; i < count; i += 1) {
      const key = generateOrderKeyBetween(cursor, null);
      keys.push(key);
      cursor = key;
    }
    return keys;
  }

  if (prev === null) {
    const keys: string[] = [];
    let cursor: string | null = next;
    for (let i = 0; i < count; i += 1) {
      const key = generateOrderKeyBetween(null, cursor);
      keys.push(key);
      cursor = key;
    }
    keys.reverse();
    return keys;
  }

  // Both bounds present: divide-and-conquer keeps generated keys logarithmically short
  const mid = Math.floor(count / 2);
  const midKey = generateOrderKeyBetween(prev, next);
  return [
    ...generateOrderKeysBetween(prev, midKey, mid),
    midKey,
    ...generateOrderKeysBetween(midKey, next, count - mid - 1),
  ];
}

export { MIN_CHAR as ORDER_KEY_MIN_CHAR };
