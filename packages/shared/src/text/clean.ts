// packages/shared/src/text/clean.ts
// One-line text cleaner for user-typed text (medical ID, blood requests, search
// links): whitespace collapses to single spaces, the ends are trimmed, and the
// result is capped at `max` characters. Kept here so the rule is tested once,
// not re-typed per screen.

/**
 * Collapses whitespace to single spaces, trims, and caps at `max` characters.
 * The cap counts code points, not UTF-16 units: slicing at `max` units can split
 * an astral character in half, and the lone surrogate left behind makes
 * `encodeURIComponent` throw when the search-link builders use the result.
 */
export const cleanInlineText = (text: string | null | undefined, max: number): string => {
  // Stop at `max` code points instead of spreading the whole string first: an
  // oversized field would otherwise allocate one array entry per code point
  // only to throw almost all of them away.
  const cleaned = (text ?? "").replace(/\s+/g, " ").trim();
  let out = "";
  let count = 0;
  for (const ch of cleaned) {
    if (count >= max) break;
    out += ch;
    count += 1;
  }
  return out;
};

/**
 * One base normalizer for comparing names ignoring case and whitespace
 * (departments, treatments, cache keys, salt names): NFKC, lowercase, trim,
 * collapse whitespace to single spaces. Every "compare ignoring case" helper
 * in the web server builds on this one chain, so the same name normalises
 * the same way everywhere.
 */
export const normalizeName = (text: string): string =>
  text.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");

/**
 * The whitespace-free form of {@link normalizeName}, for keying a lookup by
 * name ("General Medicine" and "generalmedicine" are the same key). Built on
 * the base normalizer, not a second hand-rolled chain.
 */
export const normalizeNameCompact = (text: string): string => normalizeName(text).replace(/ /g, "");
