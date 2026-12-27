import { BrandMark } from "./BrandMark.tsx";

/** The name and icon of B4Work, except where its window has the buttons to close it. */
export function AppName() {
  if (window.b4workDesktop) return null;
  return (
    <span className="flex items-center gap-2 text-sm font-semibold tracking-tight">
      <BrandMark />
      B4Work
    </span>
  );
}
