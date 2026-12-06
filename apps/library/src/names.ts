const YTDLP_ID = /\s*\[[A-Za-z0-9_-]{6,}\]$/;
const AUDIO_EXT = /\.(mp3|m4a|opus|webm|flac|wav)$/i;
const NUMBERED = /^(\d+(?:\.\d+)?)([a-z])?[\s.-]+(.+)$/;

export interface ParsedName {
  prefix?: string;
  variant?: number;
  title: string;
}

export function parseRawName(fileName: string): ParsedName {
  const stem = fileName.replace(AUDIO_EXT, "").replace(YTDLP_ID, "").replace(AUDIO_EXT, "").trim();
  const match = NUMBERED.exec(stem);
  if (match === null) return { title: stem };
  const [, number = "", letter, rest = ""] = match;
  const parsed: ParsedName = { prefix: `${number}${letter ?? ""}`, title: rest.trim() };
  if (letter !== undefined) parsed.variant = letter.charCodeAt(0) - "a".charCodeAt(0) + 2;
  return parsed;
}

const WINDOWS_FORBIDDEN = '<>:"/\\|?*';
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const MODIFIER_QUOTES = "ʿʾʻ’‘";
const COMBINING_MARK = /\p{M}/u;
const LATIN_LETTER = /\p{Script=Latin}/u;

/** Drops accents from Latin letters only, so Arabic hamza and madda marks survive. */
function foldDiacritics(s: string, quote: (c: string) => string): string {
  let afterLatin = false;
  let out = "";
  for (const c of s.normalize("NFD")) {
    if (COMBINING_MARK.test(c)) {
      if (!afterLatin) out += c;
      continue;
    }
    afterLatin = LATIN_LETTER.test(c);
    out += quote(c);
  }
  return out.normalize("NFC");
}

/** Plain Latin letters for titles: accents dropped, ayn, hamza and curly quotes become `'`. */
export function plainLatin(s: string): string {
  return foldDiacritics(s, (c) => (MODIFIER_QUOTES.includes(c) ? "'" : c));
}

const QUOTE_MARKS = `${MODIFIER_QUOTES}'"\``;

export function safeFileName(s: string): string {
  const folded = foldDiacritics(s, (c) => (QUOTE_MARKS.includes(c) ? "" : c));
  const cleaned = Array.from(folded, (c) => (c.charCodeAt(0) < 32 || WINDOWS_FORBIDDEN.includes(c) ? " " : c))
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "")
    .slice(0, 150)
    .replace(/[. ]+$/, "");
  if (cleaned.length === 0) return "Untitled";
  const dot = cleaned.indexOf(".");
  const stem = dot === -1 ? cleaned : cleaned.slice(0, dot);
  return WINDOWS_RESERVED.test(stem) ? `${stem}_${cleaned.slice(stem.length)}` : cleaned;
}

export function outputPath(t: {
  category: string;
  collection?: string;
  track?: number;
  title: string;
  performer?: string;
}): string {
  if (t.collection === undefined) {
    const name = t.performer === undefined ? t.title : `${t.title} - ${t.performer}`;
    return `${safeFileName(t.category)}/Singles/${safeFileName(name)}.opus`;
  }
  const number = t.track === undefined ? "" : `${String(t.track).padStart(2, "0")} - `;
  return `${safeFileName(t.category)}/${safeFileName(t.collection)}/${number}${safeFileName(t.title)}.opus`;
}

const bookOrder = new Intl.Collator("en", { numeric: true });

export function assignTrackNumbers(items: readonly { id: string; prefix: string }[]): Map<string, number> {
  const sorted = items.toSorted((a, b) => bookOrder.compare(a.prefix, b.prefix));
  return new Map(sorted.map((item, i) => [item.id, i + 1]));
}

export const hasArabic = (s: string): boolean => /\p{Script=Arabic}/u.test(s);
export const hasLatin = (s: string): boolean => /\p{Script=Latin}/u.test(s);
