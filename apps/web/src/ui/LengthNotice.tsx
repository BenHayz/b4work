const fmt = (count: number) => count.toLocaleString("en-US");

/**
 * Shows a quiet character count when approaching a field's limit, and a clear inline alert when
 * pasted or typed text exceeds it — instead of silently cutting off the end via HTML `maxLength`.
 */
export function LengthNotice(props: {
  id?: string;
  length: number;
  max: number;
  /** Plain-word subject, such as "A comment" or "A title". */
  label?: string;
  /** Fraction of `max` at which the quiet counter starts showing (default 0.85). */
  showFromRatio?: number;
  className?: string;
}) {
  const { id, length, max, label = "This text", showFromRatio = 0.85, className = "" } = props;
  if (length > max) {
    const over = length - max;
    return (
      <p id={id} role="alert" className={`text-xs text-danger ${className}`}>
        {label} can have up to {fmt(max)} characters ({fmt(over)} too many).
      </p>
    );
  }
  if (length >= Math.floor(max * showFromRatio)) {
    return (
      <p id={id} className={`text-xs text-ink-muted tabular-nums ${className}`}>
        {fmt(length)} of {fmt(max)}
      </p>
    );
  }
  return null;
}
