import type { BootstrapPayload } from "@b4work/contracts";
import { isModuleOn, isModuleOnAnywhere } from "../../lib/modules.ts";

/** What someone can write in the line besides the title. */
export function AddingHelp(props: {
  bootstrap: BootstrapPayload;
  /** Where the item goes when the text doesn't say it, such as "to Intake". */
  place?: string;
}) {
  const { bootstrap, place } = props;
  const slug = bootstrap.spaces[0]?.space.slug;
  const details: [examples: string[], meaning: string][] = [
    [["tomorrow", "next fri", "+3d"], "The day you plan to do it"],
    [["due:fri", "due:+2w"], "The day it has to be done by"],
    [["!urgent", "!high", "!low"], "How important it is"],
    [[slug ? `#${slug}` : "#home"], "The Space it belongs to, or a label"],
    [["~30m", "~2h"], "How long it takes"],
    ...(isModuleOn(bootstrap, "today")
      ? ([[["@morning", "@evening"], "The part of the day"]] satisfies typeof details)
      : []),
    [["every day", "every 2 weeks"], "How often it repeats"],
    [
      ["@me", "@other", ...(isModuleOnAnywhere(bootstrap, "agents") ? ["@agent"] : [])],
      "Who has to do the next step",
    ],
    [['"tomorrow"', '"P1"'], "Keep a word as part of the title"],
  ];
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
