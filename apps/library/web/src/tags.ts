import { TAG_KINDS, TAG_LABELS, type TagKey, type TagValue } from "../../src/server/wire";

/** Empty text means "remove the tag". Throws when a numeric tag is not a whole number. */
export function parseTag(key: TagKey, text: string): TagValue | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  if (TAG_KINDS[key] === "text") return trimmed;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${TAG_LABELS[key]} must be a whole number`);
  return n;
}
