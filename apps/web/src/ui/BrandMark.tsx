/** The app icon. The same shape as `public/icon.svg`, so change both together. */
export function BrandMark(props: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" aria-hidden="true" className={props.className ?? "h-6 w-6"}>
      <rect width="64" height="64" rx="14" className="fill-accent" />
      <path
        fill="#fff"
        d="M19 13h17a8.5 8.5 0 0 1 0 17H19a3 3 0 0 1-3-3V16a3 3 0 0 1 3-3Zm0 21h21a8.5 8.5 0 0 1 0 17H19a3 3 0 0 1-3-3V37a3 3 0 0 1 3-3Z"
      />
    </svg>
  );
}
