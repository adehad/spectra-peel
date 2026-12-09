import type { Field } from "../../src/manifest";

/** An amber dot after an estimated value, not italics: slanting damages Arabic diacritics. */
export function EstimatedDot({ field }: { field: Field<string> | Field<number> | undefined }) {
  if (field?.status !== "estimated") return null;
  const label =
    field.confidence === undefined
      ? "estimated"
      : `estimated, ${Math.round(field.confidence * 100)}% confidence`;
  return (
    <span className="est" title={label}>
      <span className="sr-only">{` (${label})`}</span>
    </span>
  );
}
