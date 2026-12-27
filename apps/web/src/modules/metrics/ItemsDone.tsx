import type { MetricsSummary, MetricsTotals } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { Section } from "../../ui/Section.tsx";
import { BySpace, SideBySide, WeekdayAverages } from "./Breakdown.tsx";
import { DayChart } from "./DayChart.tsx";
import { DoneItems } from "./DoneItems.tsx";
import type { Series, Wording } from "./figures.ts";

const ALL: Series<MetricsTotals>[] = [
  { name: "Items", color: "bg-accent", of: ({ itemsDone }) => itemsDone },
];
const BY_WHOM: Series<MetricsTotals>[] = [
  {
    name: "You",
    color: "bg-accent",
    of: ({ itemsDone, itemsDoneByAgents }) => itemsDone - itemsDoneByAgents,
  },
  { name: "Agents", color: "bg-teal-600", of: ({ itemsDoneByAgents }) => itemsDoneByAgents },
];
const WORDING: Wording = {
  short: (value) => String(Math.round(value * 10) / 10),
  long: (value) => countOf(value, "item"),
};

export function ItemsDone(props: {
  summary: MetricsSummary;
  todayKey: string;
  withAgents: boolean;
  onOpenItem: (itemId: string) => void;
}) {
  const { summary, todayKey } = props;
  const { days, total, spaces, doneItems } = summary;
  if (total.itemsDone === 0) {
    return (
      <p className="text-sm text-ink-secondary">
        Nothing was finished in the last {countOf(days.length / 7, "week")}. What you check off
        shows up here.
      </p>
    );
  }
  const withAgents = props.withAgents && total.itemsDoneByAgents > 0;
  const series = withAgents ? BY_WHOM : ALL;
  return (
    <>
      <DayChart days={days} series={series} wording={WORDING} todayKey={todayKey} atLeast={4} />
      <SideBySide>
        <BySpace spaces={spaces} series={series} wording={WORDING} />
        <WeekdayAverages days={days} series={series} wording={WORDING} />
      </SideBySide>
      <Section title="Items" count={total.itemsDone}>
        <DoneItems
          items={doneItems}
          total={total.itemsDone}
          todayKey={todayKey}
          hidesAgents={!withAgents}
          nameOfSpace={(id) => spaces.find(({ space }) => space?.id === id)?.space?.name}
          onOpenItem={props.onOpenItem}
        />
      </Section>
    </>
  );
}
