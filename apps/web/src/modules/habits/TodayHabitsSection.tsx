import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../../lib/api.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { activeSpaces } from "../../lib/spaces.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import type { TodaySectionProps } from "../types.ts";
import { HabitChecks } from "./HabitChecks.tsx";

/** The habits of a day, to tick off (excluding habits currently on break). */
export default function TodayHabitsSection({ dateKey, bootstrap }: TodaySectionProps) {
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.habitsList(dateKey),
    queryFn: () => api.listHabits({ dateKey }),
  });

  if (!data) {
    return isError ? (
      <LoadError message="Could not load your habits." onRetry={() => void refetch()} />
    ) : (
      <p className="text-sm text-ink-secondary">Loading...</p>
    );
  }

  const link = "text-link underline";

  if (data.habits.length === 0) {
    // Habits can be switched on in some Spaces only
    const space = activeSpaces(bootstrap.spaces).find((entry) =>
      isModuleOn(entry, "habits"),
    )?.space;
    return (
      <p className="text-sm text-ink-secondary">
        No habits yet.{" "}
        {isModuleOn(bootstrap, "habits") ? (
          <Link to="/habits" className={link}>
            Add your first habit
          </Link>
        ) : (
          space && (
            <Link
              to="/s/$slug"
              params={{ slug: space.slug }}
              search={{ view: "habits" }}
              className={link}
            >
              Add your first habit in {space.name}
            </Link>
          )
        )}
      </p>
    );
  }

  const activeHabits = data.habits.filter((entry) => !entry.onBreak);
  if (activeHabits.length === 0) {
    return (
      <p className="text-sm text-ink-secondary">
        All habits are on break.{" "}
        {isModuleOn(bootstrap, "habits") && (
          <Link to="/habits" className={link}>
            Open Habits
          </Link>
        )}
      </p>
    );
  }

  return <HabitChecks habits={activeHabits} dateKey={dateKey} />;
}
