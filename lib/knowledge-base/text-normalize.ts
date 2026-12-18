/**
 * Knowledge Base text normalization — pure, dependency-free (safe in client
 * and server code).
 *
 * Search matching is case- and accent-insensitive for Greek and Latin text:
 * Unicode NFD decomposition, removal of every combining mark (Greek tonos/
 * dialytika, Latin accents), lower-casing, and folding the Greek final sigma
 * (ς) onto σ. "πελάτης", "πελατης" and "ΠΕΛΑΤΗΣ" all normalize to "πελατησ".
 * The SAME function is applied to indexed text (lib/knowledge-base/search-
 * service.ts) and to every query, so both sides always agree.
 */

const COMBINING_MARKS = /\p{M}+/gu;

export function normalizeSearchText(input: string): string {
  return input
    .normalize("NFD")
    .replace(COMBINING_MARKS, "")
    .toLowerCase()
    .replace(/ς/g, "σ")
    .normalize("NFC");
}

/** Normalized key for uniqueness of names (categories, synonyms): accent/case-insensitive, trimmed, single-spaced. */
export function normalizeNameKey(input: string): string {
  return normalizeSearchText(input).replace(/\s+/g, " ").trim();
}

/** Whitespace-collapsed, NFC display form of a user-entered name. */
export function cleanDisplayName(input: string): string {
  return input.normalize("NFC").replace(/\s+/g, " ").trim();
}

/**
 * Splits normalized text into search tokens: runs of letters/digits only.
 * Every token is therefore safe to embed in a to_tsquery() expression —
 * no operator, quote, colon, parenthesis or backslash can survive.
 */
export function tokenize(normalized: string): string[] {
  return normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
}

const STOPWORDS = new Set([
  // English
  "the", "and", "for", "with", "from", "that", "this", "are", "was", "not", "but", "you", "your", "can", "how", "what", "when", "where", "why", "have", "has", "had", "into", "our", "its", "please", "hello", "thanks", "thank", "issue", "problem",
  // Greek (normalized — no accents, σ for final sigma)
  "και", "για", "που", "στο", "στη", "στην", "στον", "στα", "στισ", "στουσ", "απο", "με", "σε", "το", "τα", "τη", "την", "τον", "τησ", "του", "των", "τουσ", "τισ", "ειναι", "να", "θα", "δεν", "μη", "μην", "οτι", "ενα", "ενασ", "μια", "μιασ", "αυτο", "αυτη", "αυτα", "οι", "ο", "η", "εχω", "εχει", "παρακαλω", "ευχαριστω", "καλημερα", "γεια", "πωσ", "τι",
]);

/** Distinct query tokens worth searching for (stopwords and 1-char tokens dropped; capped). */
export function significantTokens(raw: string, max = 12): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of tokenize(normalizeSearchText(raw))) {
    if (t.length < 2 || STOPWORDS.has(t) || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Normalizes `original` while keeping, for every character of the
 * normalized string, the index of the original character it came from —
 * so a match found in normalized text can be cut out of the ORIGINAL text
 * (accents and case preserved) for a snippet.
 */
function normalizeWithMap(original: string): { text: string; map: number[] } {
  let text = "";
  const map: number[] = [];
  let i = 0;
  for (const ch of original) {
    const n = normalizeSearchText(ch);
    for (let k = 0; k < n.length; k++) map.push(i);
    text += n;
    i += ch.length;
  }
  return { text, map };
}

/**
 * A short excerpt of `original` around the first occurrence of any token
 * (prefix match on word starts), with the matched words wrapped in
 * «» markers the UI renders as <mark>. Returns null when nothing matches.
 * Never returns more than ~`radius*2` characters of the source.
 */
export function buildSnippet(original: string, tokens: string[], radius = 110): { text: string; highlights: Array<[number, number]> } | null {
  if (!original || tokens.length === 0) return null;
  const { text, map } = normalizeWithMap(original);
  let best = -1;
  let bestLen = 0;
  for (const t of tokens) {
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])(${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "u");
    const m = re.exec(text);
    if (m) {
      const at = m.index + m[1].length;
      if (best === -1 || at < best) {
        best = at;
        bestLen = t.length;
      }
    }
  }
  if (best === -1) return null;
  const origStart = map[best] ?? 0;
  const origEnd = (map[Math.min(best + bestLen, map.length - 1)] ?? original.length);
  let from = Math.max(0, origStart - radius);
  let to = Math.min(original.length, origEnd + radius);
  // Snap to word boundaries.
  if (from > 0) {
    const sp = original.indexOf(" ", from);
    if (sp !== -1 && sp < origStart) from = sp + 1;
  }
  if (to < original.length) {
    const sp = original.lastIndexOf(" ", to);
    if (sp > origEnd) to = sp;
  }
  const excerpt = original.slice(from, to).replace(/\s+/g, " ").trim();
  const prefix = from > 0 ? "… " : "";
  const suffix = to < original.length ? " …" : "";
  const full = `${prefix}${excerpt}${suffix}`;
  // Highlight every token occurrence inside the excerpt (word-start prefix match).
  const { text: nExcerpt, map: exMap } = normalizeWithMap(full);
  const highlights: Array<[number, number]> = [];
  for (const t of tokens) {
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])(${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\p{L}\\p{N}]*)`, "gu");
    let m: RegExpExecArray | null;
    while ((m = re.exec(nExcerpt))) {
      const s = m.index + m[1].length;
      const e = s + m[2].length;
      const os = exMap[s] ?? 0;
      const oe = e < exMap.length ? exMap[e] : full.length;
      highlights.push([os, oe]);
    }
  }
  highlights.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const h of highlights) {
    const last = merged[merged.length - 1];
    if (last && h[0] <= last[1]) last[1] = Math.max(last[1], h[1]);
    else merged.push([h[0], h[1]]);
  }
  return { text: full, highlights: merged };
}

/** Strips a trailing parenthesized qualifier (e.g. a date "(3-6-2026)") — used ONLY to flag possibly related versions, never to merge them. */
export function versionFamilyKey(title: string): string {
  return normalizeNameKey(title.replace(/\s*\([^)]*\)\s*$/u, "").replace(/[_\-–]+/g, " "));
}
