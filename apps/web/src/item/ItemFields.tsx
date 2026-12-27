import type { ItemPriority } from "@b4work/contracts";
import { isModuleOn } from "../lib/modules.ts";
import { PRIORITIES } from "../lib/priority.ts";
import { FieldValue } from "../modules/custom-fields/FieldValue.tsx";
import { ActionPicker } from "../ui/ActionPicker.tsx";
import { QuietSelect } from "../ui/QuietSelect.tsx";
import { Field } from "./Field.tsx";
import { LabelsField } from "./LabelsField.tsx";
import { WaitingFields } from "./WaitingFields.tsx";
import { WhenFields } from "./WhenFields.tsx";
import type { PartProps } from "./partProps.ts";
import type { Parts } from "./useParts.ts";

/** What is known about an item, to change right there. */
export function ItemFields(props: PartProps & { parts: Parts; onReply: () => void }) {
  const { item, place, bootstrap, parts, actions, save } = props;
  const { entry, cycles } = place;
  const ownFields = entry && isModuleOn(entry, "custom_fields") ? entry.fieldDefinitions : [];

  return (
    <div>
      {!item.parentId && (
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
                ...bootstrap.spaces.map(({ space }) => ({
                  value: space.id,
                  label: space.name,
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
      {entry && (
        <Field label="Status">
          {(id) => (
            <QuietSelect
              id={id}
              value={item.statusId ?? ""}
              onChange={(e) => {
                const status = entry.statuses.find((each) => each.id === e.target.value);
                if (status) actions.setStatus(item, status);
              }}
            >
              {entry.statuses.map((status) => (
                <option key={status.id} value={status.id}>
                  {status.name}
                </option>
              ))}
            </QuietSelect>
          )}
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
