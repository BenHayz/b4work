import type { ItemSelection } from "../../lib/useItemSelection.ts";
import { UniversalBulkBar } from "../../shell/UniversalBulkBar.tsx";
import type { SpaceViewProps } from "../types.ts";

/** What can be done with the selected items in a view of a Space. */
export function BulkSelectionBar(props: { view: SpaceViewProps; selection: ItemSelection }) {
  const { view, selection } = props;
  return (
    <UniversalBulkBar
      selectedItems={selection.selectedItems}
      selectableCount={selection.selectableCount}
      spaces={view.allSpaces ?? [view.space]}
      labels={view.labels}
      contextSpace={view.space}
      agentsEnabled={view.agentsEnabled}
      todayEnabled={view.todayEnabled}
      onSelectAll={selection.toggleAllVisible}
      onClear={selection.clearSelection}
    />
  );
}
