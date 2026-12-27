import type { SpaceViewProps } from "../types.ts";
import { Calendar } from "./Calendar.tsx";

/** What is planned and due in one Space. The search and the filters of its page work here too. */
export default function SpaceCalendarView(props: SpaceViewProps) {
  const { space, allSpaces = [space], labels = [] } = props;
  return (
    <Calendar
      workspace={{ modules: space.modules, spaces: allSpaces, labels }}
      space={space}
      filtering={props.filtering}
      optionsSlot={props.optionsSlot}
      hasToday={Boolean(props.todayEnabled)}
      hasActiveFocus={Boolean(props.hasActiveFocus)}
      dailyCapacityMinutes={props.dailyCapacityMinutes ?? null}
      onOpenItem={props.onOpenItem}
    />
  );
}
