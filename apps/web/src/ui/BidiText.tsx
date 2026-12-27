import { Fragment, type ReactNode } from "react";

/**
 * Matches characters that can alter visual ordering in an LTR context under UAX #9:
 * strong RTL scripts (Hebrew, Arabic, Syriac, Thaana, NKo, Samaritan, Mandaic, Adlam, etc.)
 * and explicit Unicode bidirectional control characters.
 */
const RTL_CHAR_CLASS =
  "\\u0590-\\u08FF\\u200F\\u202A-\\u202E\\u2066-\\u2069\\uFB1D-\\uFDFF\\uFE70-\\uFEFC\\u{10800}-\\u{10FFF}\\u{1E800}-\\u{1EFFF}";
const RTL_OR_BIDI_RE = new RegExp(`[${RTL_CHAR_CLASS}]`, "u");
const QUOTED_SEGMENT_RE = /("([^"\n]+)"|“([^”\n]+)”)/g;
const SPLIT_CONJUNCTION_RE = /(\s+and\s+|,\s+)/;
const UNQUOTED_RTL_RE = new RegExp(
  `[${RTL_CHAR_CLASS}](?:[^\\n"“”·.!?,]*[${RTL_CHAR_CLASS}])?(?:[ \\t]*\\([^)\\n]*\\)|[ \\t]+\\d+[A-Za-z0-9_-]*)*`,
  "gu",
);

export function hasRtlOrBidi(text: string): boolean {
  return RTL_OR_BIDI_RE.test(text);
}

/**
 * Wraps user-authored text embedded inside an English UI string in `<bdi>` when it contains
 * right-to-left or bidirectional control characters, preventing it from scrambling surrounding
 * English words or punctuation. Pure-LTR text is rendered directly without extra wrapper nodes.
 */
export function Bidi({
  children,
  className,
}: {
  children: string | null | undefined;
  className?: string;
}) {
  if (!children) return null;
  if (!hasRtlOrBidi(children)) return <>{children}</>;
  return <bdi className={className}>{children}</bdi>;
}

function isolateUnquotedRtl(segment: string, keyPrefix: string): ReactNode[] {
  if (!hasRtlOrBidi(segment)) return [segment];
  const parts: ReactNode[] = [];
  const chunks = segment.split(SPLIT_CONJUNCTION_RE);
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i] ?? "";
    if (!chunk) continue;
    if (!hasRtlOrBidi(chunk)) {
      parts.push(chunk);
      continue;
    }
    let lastIndex = 0;
    UNQUOTED_RTL_RE.lastIndex = 0;
    for (const match of chunk.matchAll(UNQUOTED_RTL_RE)) {
      const start = match.index ?? 0;
      const phrase = match[0];
      if (start > lastIndex) parts.push(chunk.slice(lastIndex, start));
      parts.push(<bdi key={`${keyPrefix}-${i}-${start}`}>{phrase}</bdi>);
      lastIndex = start + phrase.length;
    }
    if (lastIndex < chunk.length) parts.push(chunk.slice(lastIndex));
  }
  return parts;
}

/**
 * Renders an English UI sentence (toast, dialog heading, history summary) with any RTL quoted
 * user titles and unquoted RTL names wrapped in `<bdi>` so Arabic/Hebrew text reads naturally
 * without scrambling surrounding English words or punctuation, while keeping `textContent` exact.
 */
export function BidiSentence({ text }: { text: string }) {
  if (!hasRtlOrBidi(text)) {
    return <>{text}</>;
  }
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  QUOTED_SEGMENT_RE.lastIndex = 0;
  for (const match of text.matchAll(QUOTED_SEGMENT_RE)) {
    const start = match.index ?? 0;
    const full = match[0];
    if (start > lastIndex) {
      parts.push(...isolateUnquotedRtl(text.slice(lastIndex, start), `pre-${start}`));
    }
    const open = full[0] ?? '"';
    const close = full[full.length - 1] ?? '"';
    const inner = match[2] ?? match[3] ?? "";
    if (hasRtlOrBidi(inner)) {
      parts.push(
        <Fragment key={`q-${start}`}>
          {open}
          <bdi>{inner}</bdi>
          {close}
        </Fragment>,
      );
    } else {
      parts.push(full);
    }
    lastIndex = start + full.length;
  }
  if (lastIndex < text.length) {
    parts.push(...isolateUnquotedRtl(text.slice(lastIndex), `tail-${lastIndex}`));
  }
  return <>{parts}</>;
}
