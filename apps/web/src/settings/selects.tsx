import type { SpaceWithMeta } from "@b4work/contracts";
import { type ReactNode, useId } from "react";
import { pickableSpaces } from "../lib/spaces.ts";

/** A dropdown with its name above it. */
export function LabeledSelect(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div className="min-w-0 flex-1 basis-48 space-y-1">
      <label htmlFor={id} className="block text-xs text-ink-secondary">
        {props.label}
      </label>
      <select
        id={id}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        className="w-full rounded-md border border-border-subtle bg-surface-base px-2.5 py-1.5 text-xs text-ink-primary focus-visible:outline-hidden focus-visible:border-accent"
      >
        {props.children}
      </select>
    </div>
  );
}

/** Where new items go. An empty value means in no Space yet. */
export function SpaceSelect(props: {
  label: string;
  spaces: SpaceWithMeta[];
  value: string;
  onChange: (value: string) => void;
  /** Choices that come first. */
  children?: ReactNode;
}) {
  return (
    <LabeledSelect label={props.label} value={props.value} onChange={props.onChange}>
      {props.children}
      <option value="">Intake (no Space)</option>
      {pickableSpaces(props.spaces, props.value || null).map(({ space }) => (
        <option key={space.id} value={space.id}>
          {space.archivedAt ? `${space.name} (archived)` : space.name}
        </option>
      ))}
    </LabeledSelect>
  );
}
