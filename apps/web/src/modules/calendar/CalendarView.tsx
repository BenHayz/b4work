import { isModuleOn } from "../../lib/modules.ts";
import type { ModuleRouteProps } from "../types.ts";
import { Calendar } from "./Calendar.tsx";

/** What is planned and due in all Spaces. */
export default function CalendarView({ bootstrap, onOpenItem }: ModuleRouteProps) {
  return (
    <div className="mx-auto max-w-[100rem]">
      <Calendar
        workspace={bootstrap}
        hasToday={isModuleOn(bootstrap, "today")}
        hasActiveFocus={Boolean(bootstrap.activeFocusSession)}
        dailyCapacityMinutes={bootstrap.dailyCapacityMinutes ?? null}
        onOpenItem={onOpenItem}
      />
    </div>
  );
}
