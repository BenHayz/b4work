import type { BootstrapPayload } from "@b4work/contracts";
import { QUICK_CAPTURE_SYNTAX } from "@b4work/contracts/quickParse";
import { isModuleOn, isModuleOnAnywhere } from "../../lib/modules.ts";
import { activeSpaces } from "../../lib/spaces.ts";

/** What someone can write in the line besides the title. */
export function AddingHelp(props: {
  bootstrap: BootstrapPayload;
  /** Where the item goes when the text doesn't say it, such as "to Intake". */
  place?: string;
}) {
  const { bootstrap, place } = props;
  const slug = activeSpaces(bootstrap.spaces)[0]?.space.slug;
  const todayOn = isModuleOn(bootstrap, "today");
  const calendarOn = isModuleOn(bootstrap, "calendar");
  const agentsOn = isModuleOnAnywhere(bootstrap, "agents");

  const details: [examples: readonly string[], meaning: string][] = QUICK_CAPTURE_SYNTAX.flatMap(
    (entry): [examples: readonly string[], meaning: string][] => {
      if (entry.id === "day_slot" && !todayOn) return [];
      if (entry.id === "start_time" && !todayOn && !calendarOn) return [];
      if (entry.id === "space_or_label") {
        return [[slug ? [`#${slug}`] : entry.shortExamples, entry.meaning]];
      }
      if (entry.id === "waiting_on") {
        return [
          [agentsOn ? [...entry.shortExamples, "@agent"] : entry.shortExamples, entry.meaning],
        ];
      }
      return [[entry.shortExamples, entry.meaning]];
    },
  );

  return (
    <div className="space-y-3 p-2 text-ink-secondary">
      <p>
        Write what there is to do, and press Enter to add it{place && ` ${place}`}. You can put
        details in the same line:
      </p>
      <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-2 text-xs">
        {details.map(([examples, meaning]) => (
          <div key={meaning} className="contents">
            <dt className="flex flex-wrap gap-1.5">
              {examples.map((example) => (
                <code
                  key={example}
                  className="rounded bg-surface-card px-1.5 py-0.5 text-ink-primary"
                >
                  {example}
                </code>
              ))}
            </dt>
            <dd>{meaning}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
