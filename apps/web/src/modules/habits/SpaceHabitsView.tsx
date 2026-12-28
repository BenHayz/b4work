import type { SpaceViewProps } from "../types.ts";
import { HabitsScreen } from "./HabitsView.tsx";

export default function SpaceHabitsView({
  space,
  allSpaces,
  initialHabitId,
  initialHabitDate,
}: SpaceViewProps) {
  const habits = space.modules.find(({ manifest }) => manifest.id === "habits");
  return (
    <HabitsScreen
      spaceId={space.space.id}
      spaces={allSpaces ?? [space]}
      isOnWithoutSpace={habits?.globalMode === "enabled"}
      initialHabitId={initialHabitId}
      initialHabitDate={initialHabitDate}
    />
  );
}
