import type { Label, SpaceWithMeta } from "@b4work/contracts";
import { Link } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import type { ComponentType } from "react";
import { SettingsLayout } from "../settings/SettingsLayout.tsx";
import { PlaceIcon } from "../ui/PlaceIcon.tsx";
import { AgentsSection } from "./AgentsSection.tsx";
import { FieldsSection } from "./FieldsSection.tsx";
import { GeneralSection } from "./GeneralSection.tsx";
import { LabelsSection } from "./LabelsSection.tsx";
import { ModulesSection } from "./ModulesSection.tsx";
import { StatusesSection } from "./StatusesSection.tsx";
import {
  type SectionProps,
  type SpaceSettingsSectionId,
  spaceSettingsSections,
} from "./sections.ts";
import { TemplatesSection } from "./TemplatesSection.tsx";

const SECTION_CONTENT: Record<SpaceSettingsSectionId, ComponentType<SectionProps>> = {
  general: GeneralSection,
  modules: ModulesSection,
  statuses: StatusesSection,
  labels: LabelsSection,
  fields: FieldsSection,
  templates: TemplatesSection,
  agents: AgentsSection,
};

/** Everything about a Space that is set up once. */
export function SpaceSettingsPage(props: {
  entry: SpaceWithMeta;
  /** Of all Spaces. */
  labels: readonly Label[];
  /** All Spaces, so Settings can name where matching labels live. */
  spaces?: readonly SpaceWithMeta[];
  sectionId: SpaceSettingsSectionId;
  onDeleted: () => void;
}) {
  const { entry, sectionId } = props;
  const { space } = entry;
  const Content = SECTION_CONTENT[sectionId];
  return (
    <SettingsLayout
      head={
        <header className="space-y-1">
          <Link
            to={`/s/${space.slug}`}
            className="-ml-1.5 inline-flex max-w-full items-center gap-1.5 rounded px-1.5 py-1 text-xs text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
          >
            <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
            <PlaceIcon color={space.color} />
            <span className="b4-bidi min-w-0 truncate">{space.name}</span>
          </Link>
          <h1 className="text-xl font-semibold text-ink-primary">Space settings</h1>
        </header>
      }
      sections={spaceSettingsSections(entry)}
      activeId={sectionId}
      path={`/s/${space.slug}/settings`}
    >
      <Content
        entry={entry}
        labels={props.labels.filter(({ spaceId }) => spaceId === null || spaceId === space.id)}
        allLabels={props.labels}
        spaces={props.spaces ?? [entry]}
        onDeleted={props.onDeleted}
      />
    </SettingsLayout>
  );
}
