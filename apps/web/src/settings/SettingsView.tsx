import type { BootstrapPayload } from "@b4work/contracts";
import type { ComponentType } from "react";
import { AboutSettings } from "./AboutSettings.tsx";
import { BackupsSettings } from "./BackupsSettings.tsx";
import { ConnectionsSettings } from "./ConnectionsSettings.tsx";
import { GeneralSettings } from "./GeneralSettings.tsx";
import { ImportExportSettings } from "./ImportExportSettings.tsx";
import { ModulesSettings } from "./ModulesSettings.tsx";
import { SettingsLayout } from "./SettingsLayout.tsx";
import { SETTINGS_SECTIONS, type SettingsSectionId } from "./sections.ts";

interface SettingsSectionProps {
  bootstrap: BootstrapPayload;
  onOpenItem?: (itemId: string) => void;
  onOpenPage?: (pageId: string, spaceId?: string | null) => void;
}

const SECTION_CONTENT: Record<SettingsSectionId, ComponentType<SettingsSectionProps>> = {
  general: GeneralSettings,
  modules: ModulesSettings,
  backups: BackupsSettings,
  data: ImportExportSettings,
  connections: ConnectionsSettings,
  about: AboutSettings,
};

export function SettingsView(props: {
  bootstrap: BootstrapPayload;
  sectionId: SettingsSectionId;
  onOpenItem?: (itemId: string) => void;
  onOpenPage?: (pageId: string, spaceId?: string | null) => void;
}) {
  const Content = SECTION_CONTENT[props.sectionId];
  return (
    <SettingsLayout
      head={<h1 className="text-xl font-semibold text-ink-primary">Settings</h1>}
      sections={SETTINGS_SECTIONS}
      activeId={props.sectionId}
      path="/settings"
    >
      <Content
        bootstrap={props.bootstrap}
        onOpenItem={props.onOpenItem}
        onOpenPage={props.onOpenPage}
      />
    </SettingsLayout>
  );
}
