import type { EffectiveModuleState, ModuleId } from "@b4work/contracts";
import { Link } from "@tanstack/react-router";
import { BulkChanges } from "./BulkChanges.tsx";
import { ChangeLog } from "./ChangeLog.tsx";
import { Trash } from "./Trash.tsx";

/** Whether a module is on, at least in some Spaces. */
export type IsModuleOn = (id: ModuleId) => boolean;

/** `section` is what the address says, so that a link can open the trash. */
const TABS = [
  { section: undefined, label: "Changes" },
  { section: "bulk", label: "Bulk changes" },
  { section: "trash", label: "Trash" },
] as const;

export function HistoryView(props: {
  modules: EffectiveModuleState[];
  section?: string;
  threadId?: string;
  batchId?: string;
  onOpenItem?: (itemId: string) => void;
  onOpenPage?: (pageId: string, spaceId?: string | null) => void;
}) {
  const tab = TABS.find(({ section }) => section === props.section) ?? TABS[0];
  const isModuleOn: IsModuleOn = (id) =>
    props.modules.some((state) => state.manifest.id === id && state.globalMode !== "disabled");

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <h1 className="text-xl font-semibold text-ink-primary">History</h1>
      <nav aria-label="Kinds of history" className="flex gap-5 border-b border-border-subtle">
        {TABS.map(({ section, label }) => (
          <Link
            key={label}
            to="/activity"
            search={(prev: Record<string, unknown>) => ({
              ...prev,
              section,
              thread: undefined,
              batch: undefined,
            })}
            aria-current={label === tab.label ? "page" : undefined}
            className={`-mb-px text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent ${
              label === tab.label
                ? "border-b-2 border-accent pb-2 text-ink-primary forced-colors:border-b-[3px] forced-colors:border-[Highlight] forced-colors:pb-[7px] forced-colors:font-semibold"
                : "border-b-0 pb-[10px] text-ink-secondary hover:text-ink-primary"
            }`}
          >
            {label}
          </Link>
        ))}
      </nav>
      {tab.section === "trash" ? (
        <Trash isModuleOn={isModuleOn} />
      ) : tab.section === "bulk" ? (
        <BulkChanges onOpenItem={props.onOpenItem} onOpenPage={props.onOpenPage} />
      ) : (
        <ChangeLog isModuleOn={isModuleOn} threadId={props.threadId} batchId={props.batchId} />
      )}
    </div>
  );
}
