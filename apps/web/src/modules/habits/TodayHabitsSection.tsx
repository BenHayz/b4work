import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../../lib/api.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { activeSpaces } from "../../lib/spaces.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import type { TodaySectionProps } from "../types.ts";
import { HabitChecks } from "./HabitChecks.tsx";

/** The habits of a day, to tick off. */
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

  if (data.habits.length === 0) {
    // Habits can be switched on in some Spaces only
    const space = activeSpaces(bootstrap.spaces).find((entry) =>
      isModuleOn(entry, "habits"),
    )?.space;
    const link = "text-link underline";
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

  return <HabitChecks habits={data.habits} dateKey={dateKey} />;
}
