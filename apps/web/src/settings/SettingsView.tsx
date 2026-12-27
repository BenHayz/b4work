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

const SECTION_CONTENT: Record<SettingsSectionId, ComponentType<{ bootstrap: BootstrapPayload }>> = {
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
}) {
  const Content = SECTION_CONTENT[props.sectionId];
  return (
    <SettingsLayout
      head={<h1 className="text-xl font-semibold text-ink-primary">Settings</h1>}
      sections={SETTINGS_SECTIONS}
      activeId={props.sectionId}
      path="/settings"
    >
      <Content bootstrap={props.bootstrap} />
    </SettingsLayout>
  );
}
