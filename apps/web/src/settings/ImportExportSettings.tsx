import type { BootstrapPayload } from "@b4work/contracts";
import { Download } from "lucide-react";
import { api } from "../lib/api.ts";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { ImportCalendarCard } from "./ImportCalendarCard.tsx";
import { ImportTasksCard } from "./ImportTasksCard.tsx";
import { MarkdownFolderCard } from "./MarkdownFolderCard.tsx";
import { SettingsCard } from "./SettingsCard.tsx";

export function ImportExportSettings(props: { bootstrap: BootstrapPayload }) {
  return (
    <>
      <ImportTasksCard spaces={props.bootstrap.spaces} />
      <ImportCalendarCard spaces={props.bootstrap.spaces} />
      <SettingsCard
        title="Export everything"
        description="JSON can be imported again, here or in another B4Work. It leaves out History and old versions of pages. A backup has those too. Markdown is one long file to read. Neither has the pictures and files of your texts in it, but the folder below does."
      >
        <div className="flex flex-wrap gap-2">
          <a href={api.getExportUrl("json")} download className={SECONDARY_BUTTON}>
            <Download className="h-3.5 w-3.5" />
            JSON
          </a>
          <a href={api.getExportUrl("markdown")} download className={SECONDARY_BUTTON}>
            <Download className="h-3.5 w-3.5" />
            Markdown
          </a>
        </div>
      </SettingsCard>
      <MarkdownFolderCard />
    </>
  );
}
