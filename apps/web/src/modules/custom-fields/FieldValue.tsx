import type { FieldDefinition } from "@b4work/contracts";
import { capitalize } from "@b4work/contracts/words";
import { ExternalLink, Star } from "lucide-react";
import { useEffect, useRef } from "react";
import { completeAddress } from "../../lib/addresses.ts";
import { dayInWords } from "../../lib/date.ts";
import { TOOL_BUTTON } from "../../ui/buttonStyles.ts";
import { DateField } from "../../ui/DateField.tsx";
import { QUIET_FIELD } from "../../ui/fieldStyles.ts";
import { NumberField } from "../../ui/NumberField.tsx";
import { QuietSelect } from "../../ui/QuietSelect.tsx";
import { SavedInput } from "../../ui/SavedInput.tsx";

const EMPTY = "—";

/** What an item has in one of the fields that its Space has added, to change right there. */
export function FieldValue(props: {
  id?: string;
  /** For a table, where no label is next to it. */
  "aria-label"?: string;
  def: FieldDefinition;
  value: unknown;
  todayKey: string;
  /** Narrow table cells align numbers to the right and use shorter error messages. */
  compact?: boolean;
  /** Someone has just added this field to a subtask, so focus it right away. */
  opensItself?: boolean;
  onSave: (value: unknown) => Promise<unknown>;
}) {
  const { id, def, value, compact, opensItself = false, onSave } = props;
  const label = props["aria-label"];
  const checkboxRef = useRef<HTMLInputElement | null>(null);
  const firstStarRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!opensItself) return;
    if (def.type === "checkbox") checkboxRef.current?.focus();
    else if (def.type === "rating") firstStarRef.current?.focus();
  }, [opensItself, def.type]);
  // Every failed change already shows a message
  const save = (next: unknown) => void onSave(next).catch(() => {});

  switch (def.type) {
    case "checkbox":
      return (
        <input
          ref={checkboxRef}
          id={id}
          type="checkbox"
          aria-label={label}
          checked={Boolean(value)}
          onChange={(e) => save(e.target.checked)}
          className="m-1.5 block h-3.5 w-3.5 accent-accent"
        />
      );
    case "select": {
      const choice = typeof value === "string" ? value : "";
      return (
        <QuietSelect
          id={id}
          aria-label={label}
          opensItself={opensItself}
          isEmpty={!choice}
          value={choice}
          onChange={(e) => save(e.target.value || null)}
        >
          <option value="">{EMPTY}</option>
          {/* Someone can have renamed or removed what this item has */}
          {[...new Set([...def.options, choice])].filter(Boolean).map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </QuietSelect>
      );
    }
    case "date": {
      const dateKey = typeof value === "string" ? value.slice(0, 10) : "";
      return (
        <DateField
          id={id}
          aria-label={label}
          opensItself={opensItself}
          value={dateKey}
          words={dateKey ? capitalize(dayInWords(dateKey, props.todayKey)) : EMPTY}
          onCommit={save}
          className={QUIET_FIELD}
        />
      );
    }
    case "rating": {
      const rating = typeof value === "number" ? value : 0;
      return (
        <fieldset aria-label={label ?? def.label} className="flex items-center py-0.5">
          {[1, 2, 3, 4, 5].map((stars) => (
            <button
              key={stars}
              ref={stars === 1 ? firstStarRef : undefined}
              type="button"
              aria-label={stars === 1 ? "1 star" : `${stars} stars`}
              aria-pressed={rating === stars}
              onClick={() => save(rating === stars ? null : stars)}
              className="rounded p-1 focus-visible:outline-hidden hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:p-2"
            >
              <Star
                className={`h-3.5 w-3.5 ${
                  stars <= rating ? "fill-amber-400 text-amber-400" : "text-ink-muted/50"
                }`}
              />
            </button>
          ))}
        </fieldset>
      );
    }
    case "number": {
      const amount = typeof value === "number" ? value : null;
      return (
        <NumberField
          id={id}
          aria-label={label}
          opensItself={opensItself}
          value={amount}
          placeholder={EMPTY}
          compact={compact}
          onSave={onSave}
        />
      );
    }
    default: {
      const text = String(value ?? "");
      const inputType = def.type === "url" ? "url" : "text";
      return (
        <span className="flex items-center gap-1">
          <SavedInput
            id={id}
            aria-label={label}
            opensItself={opensItself}
            type={inputType}
            value={text}
            placeholder={EMPTY}
            onSave={(next) => {
              if (next === "") return onSave(null);
              return onSave(def.type === "url" ? completeAddress(next) : next);
            }}
            className="w-full min-w-24"
          />
          {def.type === "url" && /^https?:\/\//i.test(text) && (
            <a
              href={text}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open ${label ?? def.label}`}
              title="Open"
              className={TOOL_BUTTON}
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          )}
        </span>
      );
    }
  }
}
