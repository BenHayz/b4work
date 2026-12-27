import type { FieldDefinition, Space } from "@b4work/contracts";
import {
  REQUEST_FIELD_TYPES,
  type RequestFields,
  readRequestFields,
} from "@b4work/contracts/requests";
import { useSaveSpace } from "../lib/useSaveSpace.ts";
import { SettingsCard } from "../settings/SettingsCard.tsx";
import { LabeledSelect } from "../settings/selects.tsx";

const ROLES: ReadonlyArray<{ role: keyof RequestFields; label: string }> = [
  { role: "arrived", label: "The day it arrived" },
  { role: "target", label: "The day you want it" },
  { role: "leadDays", label: "How many days before to ask" },
  { role: "lastArrived", label: "The day the last one arrived" },
];

/** Which custom fields hold the dates of the repeating requests of a Space. */
export function RequestsCard(props: { space: Space; fields: readonly FieldDefinition[] }) {
  const { space, fields } = props;
  const { save } = useSaveSpace(space);
  const picked = readRequestFields(space.settings, fields);
  const used = Object.values(picked ?? {});

  function pick(role: keyof RequestFields, key: string) {
    const requests = role === "arrived" && !key ? null : { ...picked, [role]: key || undefined };
    const message =
      picked && requests
        ? "Changed the fields for repeating requests"
        : `Turned ${requests ? "on" : "off"} repeating requests in “${space.name}”`;
    // Every failed change already shows a message
    save({ settings: { requests } }, message).catch(() => {});
  }

  return (
    <SettingsCard
      title="Repeating requests"
      description="For things that you ask for every month and then wait for, such as a report. When you mark one as done, the day it arrived is filled in, and the next one is planned from that day on."
    >
      {fields.some(({ type }) => type === REQUEST_FIELD_TYPES.arrived) ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {ROLES.filter(({ role }) => picked || role === "arrived").map(({ role, label }) => (
            <LabeledSelect
              key={role}
              label={label}
              value={picked?.[role] ?? ""}
              onChange={(key) => pick(role, key)}
            >
              <option value="">{role === "arrived" ? "Off" : "No field"}</option>
              {fields
                .filter(
                  ({ type, key }) =>
                    type === REQUEST_FIELD_TYPES[role] &&
                    (key === picked?.[role] || !used.includes(key)),
                )
                .map(({ key, label: name }) => (
                  <option key={key} value={key}>
                    {name}
                  </option>
                ))}
            </LabeledSelect>
          ))}
        </div>
      ) : (
        <p className="text-xs text-ink-secondary">
          To turn this on, add a field for the day it arrived first. It holds a “Day”.
        </p>
      )}
    </SettingsCard>
  );
}
