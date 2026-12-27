import type { Place } from "../lib/places.ts";

/** The icon of a page of the app, or the dot of a Space. */
export function PlaceIcon({ icon: Icon, color }: Pick<Place, "icon" | "color">) {
  if (Icon) return <Icon className="h-4 w-4 shrink-0" />;
  return (
    <span className="flex h-4 w-4 shrink-0 items-center justify-center">
      <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: color }} />
    </span>
  );
}
