import type { SpaceViewProps } from "../types.ts";
import { PagesScreen } from "./PagesView.tsx";

export default function SpacePagesView({ space, allSpaces, pins, onOpenItem }: SpaceViewProps) {
  return (
    <PagesScreen
      spaceId={space.space.id}
      modules={space.modules}
      spaces={allSpaces ?? [space]}
      pins={pins ?? []}
      onOpenItem={onOpenItem}
    />
  );
}
