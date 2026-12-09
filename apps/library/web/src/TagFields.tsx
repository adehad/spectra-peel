import type { Field, Track } from "../../src/manifest";
import { TAG_KINDS, TAG_LABELS, TAG_ORDER, type TagKey } from "../../src/server/wire";
import { commitDraft, setDraft, tagInputId } from "./actions";
import { EstimatedDot } from "./EstimatedDot";
import { cx } from "./format";
import { draftKey, useLibrary } from "./store";

interface TagFieldProps {
  id: string;
  tagKey: TagKey;
  field: Field<string> | Field<number> | undefined;
}

function TagField({ id, tagKey, field }: TagFieldProps) {
  const draft = useLibrary((s) => s.drafts.get(draftKey(id, tagKey)));
  const value = draft?.text ?? (field === undefined ? "" : String(field.value));
  const inputId = tagInputId(tagKey);
  return (
    <div className={cx("tag", draft !== undefined && "unsaved", draft?.conflict === true && "conflict")}>
      <label htmlFor={inputId}>
        {TAG_LABELS[tagKey]}
        <EstimatedDot field={field} />
      </label>
      <input
        id={inputId}
        data-tag-input=""
        dir="auto"
        className={tagKey === "titleArabic" ? "ar" : undefined}
        inputMode={TAG_KINDS[tagKey] === "number" ? "numeric" : "text"}
        value={value}
        onChange={(e) => setDraft(id, tagKey, e.target.value)}
        onBlur={() => void commitDraft(id, tagKey)}
      />
    </div>
  );
}

/** `channel` comes from the metadata fetch and is not a tag, so it is shown but never edited. */
export function TagFields({ track }: { track: Track }) {
  return (
    <form className="tags" aria-label="Tags" onSubmit={(e) => e.preventDefault()}>
      {TAG_ORDER.map((key) => (
        <TagField key={key} id={track.id} tagKey={key} field={track.tags[key]} />
      ))}
      {track.channel !== undefined && (
        <div className="tag readonly">
          <label htmlFor="track-channel">Channel</label>
          <output id="track-channel" dir="auto">
            {track.channel}
          </output>
        </div>
      )}
    </form>
  );
}
