import type { ItemPriority } from "@b4work/contracts";
import {
  itemStatusChoices,
  selectedItemStatusId,
  usesSpaceStatusesForSubtasks,
} from "@b4work/contracts/statuses";
import { capitalize } from "@b4work/contracts/words";
import { dayInWords, formatDoneTooltip, localDateKeyFromTimestamp } from "../lib/date.ts";
import { isModuleOn } from "../lib/modules.ts";
import { PRIORITIES } from "../lib/priority.ts";
import { pickableSpaces } from "../lib/spaces.ts";
import { FieldValue } from "../modules/custom-fields/FieldValue.tsx";
import { ActionPicker } from "../ui/ActionPicker.tsx";
import { Bidi } from "../ui/BidiText.tsx";
import { QUIET_FIELD } from "../ui/fieldStyles.ts";
import { QuietSelect } from "../ui/QuietSelect.tsx";
import { Field } from "./Field.tsx";
import { LabelsField } from "./LabelsField.tsx";
import type { PartProps } from "./partProps.ts";
import type { OptionalKeys, Parts } from "./useParts.ts";
import { WaitingFields } from "./WaitingFields.tsx";
import { WhenFields } from "./WhenFields.tsx";

/** What is known about an item, to change right there. */
export function ItemFields(
  props: PartProps & {
    parts: Parts;
    customFields?: OptionalKeys;
    parentTitle?: string | null;
    onPickParent?: () => void;
    onReply: () => void;
  },
) {
  const { item, place, bootstrap, parts, customFields, actions, save } = props;
  const { entry, projects, cycles } = place;
  const isSubtask = item.parentId !== null;
  const fullSubtaskStatuses = usesSpaceStatusesForSubtasks(entry?.space);
  const statusChoices = entry
    ? itemStatusChoices(entry.statuses, item, { fullSubtaskStatuses })
    : [];
  const selectedStatusId = entry
    ? selectedItemStatusId(entry.statuses, item, { fullSubtaskStatuses })
    : "";
  const allOwnFields = entry && isModuleOn(entry, "custom_fields") ? entry.fieldDefinitions : [];
  const ownFields =
    isSubtask && !fullSubtaskStatuses && customFields
      ? allOwnFields.filter((def) => customFields.has(def.key))
      : allOwnFields;
  const doneDateKey = item.completedAt ? localDateKeyFromTimestamp(item.completedAt) : null;
  const doneTooltip = item.completedAt ? formatDoneTooltip(item.completedAt) : undefined;

  return (
    <div>
      {!isSubtask && (
        <Field label="Space">
          {(id) => (
            <ActionPicker
              id={id}
              label="Space"
              placeholder="No Space"
              searchPlaceholder="Filter spaces…"
              variant="quiet"
              isEmpty={!item.spaceId}
              value={item.spaceId ?? ""}
              options={[
                { value: "", label: "No Space" },
                ...pickableSpaces(bootstrap.spaces, item.spaceId).map(({ space }) => ({
                  value: space.id,
                  label: space.archivedAt ? `${space.name} (archived)` : space.name,
                  color: space.color,
                })),
              ]}
              onSelect={(spaceId) => {
                const chosen = bootstrap.spaces.find(({ space }) => space.id === spaceId);
                actions.moveToSpace(item, chosen?.space ?? null, entry?.space ?? null);
              }}
            />
          )}
        </Field>
      )}
      {isSubtask && props.onPickParent && (
        <Field label="Part of">
          {(id) => (
            <button
              id={id}
              type="button"
              onClick={props.onPickParent}
              className={`${QUIET_FIELD} max-w-full truncate text-left text-ink-primary`}
            >
              <Bidi className="b4-bidi">{props.parentTitle ?? item.parentTitle ?? "Parent"}</Bidi>
            </button>
          )}
        </Field>
      )}
      {entry && projects.length > 0 && (
        <Field label="Project">
          {(id) => (
            <ActionPicker
              id={id}
              label="Project"
              placeholder="No project"
              searchPlaceholder="Filter projects…"
              variant="quiet"
              isEmpty={!item.projectId}
              value={item.projectId ?? ""}
              options={[
                { value: "", label: "No project" },
                ...projects.map((project) => ({
                  value: project.id,
                  label: project.archivedAt ? `${project.name} (archived)` : project.name,
                  color: project.color,
                })),
              ]}
              onSelect={(projectId) => {
                void save({ projectId: projectId || null });
              }}
            />
          )}
        </Field>
      )}
      {entry && statusChoices.length > 0 && (
        <Field label="Status">
          {(id) => (
            <QuietSelect
              id={id}
              value={selectedStatusId}
              onChange={(e) => {
                const status = statusChoices.find((each) => each.id === e.target.value);
                if (status) actions.setStatus(item, status);
              }}
            >
              {statusChoices.map((status) => (
                <option key={status.id} value={status.id}>
                  {status.name}
                </option>
              ))}
            </QuietSelect>
          )}
        </Field>
      )}
      {doneDateKey && (
        <Field label="Done">
          <span title={doneTooltip} className="px-1.5 py-1 text-xs text-ink-secondary">
            {capitalize(dayInWords(doneDateKey, actions.todayKey))}
          </span>
        </Field>
      )}
      <Field label="Priority">
        {(id) => (
          <QuietSelect
            id={id}
            isEmpty={item.priority === "none"}
            value={item.priority}
            onChange={(e) => void save({ priority: e.target.value as ItemPriority })}
          >
            {PRIORITIES.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </QuietSelect>
        )}
      </Field>
      <WhenFields {...props} />
      <WaitingFields {...props} />
      {parts.has("cycle") && cycles.length > 0 && (
        <Field label="Cycle">
          {(id) => (
            <QuietSelect
              id={id}
              opensItself={parts.isNew("cycle")}
              isEmpty={!item.cycleId}
              value={item.cycleId ?? ""}
              onChange={(e) => void save({ cycleId: e.target.value || null })}
            >
              <option value="">None</option>
              {cycles.map((cycle) => (
                <option key={cycle.id} value={cycle.id}>
                  {cycle.name}
                </option>
              ))}
            </QuietSelect>
          )}
        </Field>
      )}
      {parts.has("labels") && <LabelsField {...props} opensItself={parts.isNew("labels")} />}
      {ownFields.map((def) => {
        const value = (id?: string) => (
          <FieldValue
            id={id}
            def={def}
            value={item.fields[def.key]}
            todayKey={actions.todayKey}
            opensItself={isSubtask && Boolean(customFields?.isNew(def.key))}
            onSave={(next) => save({ fields: { [def.key]: next } })}
          />
        );
        return (
          <Field key={def.id} label={def.label}>
            {def.type === "rating" ? value() : value}
          </Field>
        );
      })}
    </div>
  );
}
