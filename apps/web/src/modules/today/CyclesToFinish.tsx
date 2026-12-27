import type { BootstrapPayload } from "@b4work/contracts";
import { Section } from "../../ui/Section.tsx";
import { CycleSummaries } from "../cycles/CycleSummaries.tsx";

/** Cycles whose time is up, while items in them are still open. */
export function CyclesToFinish(props: { bootstrap: BootstrapPayload }) {
  const cycles = (props.bootstrap.activeCycles ?? []).filter(({ status }) => status === "overdue");
  if (cycles.length === 0) return null;
  return (
    <Section title="Cycles to finish">
      <CycleSummaries cycles={cycles} showsSpace />
    </Section>
  );
}
