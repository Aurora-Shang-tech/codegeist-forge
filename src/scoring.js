/**
 * ContextHeal — pure text matching engine.
 *
 * These helpers have no Forge dependencies, so they can be unit-tested with
 * plain Node. They power two things:
 *   1. Keyword extraction from Jira issue text (to search Jira/Confluence).
 *   2. Match scoring between a symptom description and stored fix rules.
 */

/**
 * Very small English stopword list. Kept intentionally tiny: operational
 * vocabulary ("db", "api", "ci") must never be filtered out, so only obvious
 * filler words belong here.
 */
export const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'is',
  'are', 'was', 'were', 'be', 'been', 'being', 'this', 'that', 'these',
  'those', 'it', 'its', 'as', 'at', 'by', 'from', 'not', 'but', 'if', 'then',
  'than', 'so', 'do', 'does', 'did', 'we', 'you', 'they', 'he', 'she', 'i',
  'our', 'your', 'their', 'my', 'me', 'him', 'her', 'them', 'us', 'am',
  'into', 'about', 'after', 'before', 'over', 'under', 'again', 'further',
  'once', 'here', 'there', 'when', 'where', 'why', 'how', 'all', 'any',
  'both', 'each', 'few', 'more', 'most', 'other', 'some', 'such', 'no',
  'nor', 'only', 'own', 'same', 'too', 'very', 'can', 'will', 'just',
  'should', 'now',
]);

/**
 * Normalize free text for comparison: lowercase, replace every run of
 * non-letter/non-digit characters (punctuation, markdown, emoji…) with a
 * single space, and trim. Unicode letters and digits are preserved so that
 * CJK and other non-Latin text still produces usable tokens.
 */
export function normalizeText(text) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Lightweight English stemming, tuned for recall (not linguistic correctness):
 * it unifies plural/derivative forms of the SAME word so that "exhausted"
 * matches "exhaustion" and "timeouts" matches "timeout". Non-Latin tokens
 * (CJK etc.) carry none of these suffixes and pass through untouched.
 * Guards on length keep short tokens ("db", "api", "max") intact.
 */
function stem(token) {
  if (token.length <= 3) {
    return token;
  }
  let result = token;
  // Plurals first, then derivational suffixes ("connections" → "connection"
  // → "connect").
  if (result.endsWith('ies') && result.length >= 5) {
    result = `${result.slice(0, -3)}y`;
  } else if (result.endsWith('es') && result.length >= 5) {
    result = result.slice(0, -2);
  } else if (result.endsWith('s') && !result.endsWith('ss') && result.length >= 4) {
    result = result.slice(0, -1);
  }
  // Strip one derivational suffix; when the remainder ends in a doubled
  // consonant (running → runn, stopped → stopp), drop one character.
  for (const [suffix, minRemainder] of [['ion', 6], ['ing', 6], ['ed', 5]]) {
    if (result.endsWith(suffix) && result.length >= minRemainder) {
      result = result.slice(0, -suffix.length);
      const last = result[result.length - 1];
      const secondLast = result[result.length - 2];
      if (result.length >= 2 && last === secondLast && !'aeioulsz'.includes(last)) {
        result = result.slice(0, -1);
      }
      break;
    }
  }
  return result;
}

/**
 * Split text into comparable tokens: normalized, stopwords and single
 * characters removed, then lightly stemmed. Duplicates are kept — keyTerms()
 * uses them for frequency ranking.
 */
export function tokenize(text) {
  return normalizeText(text)
    .split(' ')
    .filter((token) => token.length >= 2 && !STOPWORDS.has(token))
    .map(stem)
    .filter((token) => token.length >= 2);
}

/**
 * Pick the most significant terms of a text, ranked by frequency and then by
 * first occurrence (so the result is stable across runs). Returns at most
 * `maxTerms` terms (default 8).
 */
export function keyTerms(text, maxTerms = 8) {
  const tokens = tokenize(text);
  const counts = new Map();
  const firstIndex = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    counts.set(token, (counts.get(token) ?? 0) + 1);
    if (!firstIndex.has(token)) {
      firstIndex.set(token, i);
    }
  }
  return [...counts.keys()]
    .sort(
      (a, b) =>
        counts.get(b) - counts.get(a) || firstIndex.get(a) - firstIndex.get(b),
    )
    .slice(0, maxTerms);
}

/**
 * Jaccard similarity between two token arrays: |intersection| / |union|.
 * Returns 0 when both sets are empty (nothing in common is not a match).
 */
export function jaccardSimilarity(tokensA, tokensB) {
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  if (setA.size === 0 && setB.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) {
      intersection += 1;
    }
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Overlap coefficient: |A ∩ B| / min(|A|, |B|). Unlike Jaccard it does not
 * penalize a short query for the rule's length — a 5-word issue title that
 * is fully contained in a 25-word rule still scores 1. This fixes the
 * short-title recall dilution problem.
 */
export function overlapCoefficient(tokensA, tokensB) {
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  if (setA.size === 0 || setB.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) {
      intersection += 1;
    }
  }
  return intersection / Math.min(setA.size, setB.size);
}

/**
 * Hybrid match score used for rule recall: 65% overlap coefficient (short
 * queries are not diluted by long rules) + 35% Jaccard (penalizes loosely
 * related bags of words). Returns 0 for disjoint or empty inputs.
 */
export function hybridSimilarity(tokensA, tokensB) {
  return 0.65 * overlapCoefficient(tokensA, tokensB) + 0.35 * jaccardSimilarity(tokensA, tokensB);
}

/**
 * Build a filesystem/storage-safe slug from free text (used to derive
 * readable rule ids). Truncates to `maxLength` without leaving a trailing
 * dash.
 */
export function slugify(text, maxLength = 48) {
  const slug = tokenize(text).join('-');
  return slug.slice(0, maxLength).replace(/-+$/, '');
}
