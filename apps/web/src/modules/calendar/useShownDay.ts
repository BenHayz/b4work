import { useNavigate, useSearch } from "@tanstack/react-router";

/**
 * The day that the calendar is at. The address says which one, unless it is today. `go` gets that day
 * and says where to go from there, so that two quick steps lead twice as far.
 */
export function useShownDay(
  todayKey: string,
): [dateKey: string, go: (next: (dateKey: string) => string) => void] {
  const { date } = useSearch({ strict: false }) as { date?: string };
  const navigate = useNavigate();
  return [
    date ?? todayKey,
    (next) =>
      void navigate({
        to: ".",
        replace: true,
        search: (before: { date?: string }) => {
          const dateKey = next(before.date ?? todayKey);
          return { ...before, date: dateKey === todayKey ? undefined : dateKey };
        },
      }),
  ];
}
