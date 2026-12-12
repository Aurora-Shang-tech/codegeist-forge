/**
 * ContextHeal — self-evolving fix-rule memory, persisted in Forge KVS.
 *
 * The store keeps two kinds of entries:
 *   - `rules:index` → `{ ids: string[] }`: a lightweight list of rule ids.
 *   - `rules:item:<id>` → the full rule object.
 *
 * Splitting index and items keeps every KVS value small (the 512 KB per-value
 * limit is far away) and lets rules grow independently. The index is allowed
 * to drift (e.g. a manually deleted item) and is compacted automatically the
 * next time rules are loaded.
 *
 * All functions take their dependencies (`kvs`, `crypto`, `now`) through the
 * factory below, so unit tests can run against an in-memory mock with a
 * frozen clock. The Forge adapter (src/index.js) wires the real clients.
 *
 * ## Concurrency assumption (single-writer)
 *
 * `upsertRule` and the hit counters perform read-modify-write cycles (read
 * item/index, compute, write back). Forge KVS has no compare-and-swap for
 * plain values — `kvs.transact()` only offers conditional batch writes built
 * on entity-style filters, which cannot express "write only if the index
 * still equals what I read". So this store assumes writes for a given key are
 * serialized (the realistic case for a single team's Rovo agent). Under truly
 * concurrent writers the worst case is a lost index append or hit count:
 *   - a lost index append self-heals: the item persists, and re-recording
 *     the same symptom signature re-appends it to the index;
 *   - hit counts are best-effort telemetry.
 * If this app ever serves many concurrent writers, migrate the index and
 * counters to a strategy with real atomic primitives first.
 */

import { normalizeText, tokenize, hybridSimilarity } from './scoring.js';
import { validateIssueKey } from './validation.js';

const INDEX_KEY = 'rules:index';
const MAX_STEPS = 20;
const MAX_TAGS = 10;
const MAX_SOURCE_ISSUES = 20;
const DEFAULT_MATCH_LIMIT = 5;

/**
 * Forge KVS key rules: keys must match `/^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/`
 * (length 1–500) — slashes are NOT allowed, which is why the layout uses
 * colons. Rule ids are additionally restricted to `[a-zA-Z0-9._-]` so the
 * composed item keys always satisfy the pattern.
 */
const MAX_KEY_LENGTH = 500;
const ID_SAFE_PATTERN = /[^a-zA-Z0-9._-]/g;

const ruleKey = (id) => {
  const key = `rules:item:${id}`;
  if (key.length > MAX_KEY_LENGTH) {
    throw new Error(`KVS key exceeds ${MAX_KEY_LENGTH} characters: ${key}`);
  }
  return key;
};

/**
 * Laplace-style confidence: a brand-new rule starts at 0.5 and every
 * confirmation pushes it towards 1 without ever reaching it.
 *   confirmations 0 → 0.5, 1 → 0.67, 2 → 0.75, 3 → 0.8, …
 */
function computeConfidence(confirmations) {
  return Math.round(((confirmations + 1) / (confirmations + 2)) * 100) / 100;
}

/**
 * Ordered union of two lists: keeps existing entries first, appends only new
 * ones, and never exceeds `cap` entries. Used when merging duplicate rules.
 */
function union(existing, incoming, cap) {
  const result = [...existing];
  for (const item of incoming) {
    if (result.includes(item)) {
      continue;
    }
    if (result.length >= cap) {
      break;
    }
    result.push(item);
  }
  return result;
}

export function createMemoryStore({ kvs, crypto, now = () => new Date().toISOString() }) {
  if (!kvs || typeof kvs.get !== 'function' || typeof kvs.set !== 'function') {
    throw new TypeError('createMemoryStore requires a kvs client with get/set');
  }
  if (!crypto || typeof crypto.createHash !== 'function') {
    throw new TypeError('createMemoryStore requires a crypto object with createHash');
  }

  async function readIndex() {
    const index = await kvs.get(INDEX_KEY);
    return Array.isArray(index?.ids) ? index.ids : [];
  }

  async function writeIndex(ids) {
    await kvs.set(INDEX_KEY, { ids });
  }

  /**
   * Load every rule referenced by the index. Items that vanished are skipped
   * and the index is compacted (self-healing) so the drift does not repeat.
   */
  async function loadAllRules() {
    const ids = await readIndex();
    const items = await Promise.all(ids.map((id) => kvs.get(ruleKey(id))));
    const rules = [];
    const missingIds = [];
    ids.forEach((id, position) => {
      const item = items[position];
      if (item === undefined || item === null) {
        missingIds.push(id);
      } else {
        rules.push(item);
      }
    });
    if (missingIds.length > 0) {
      // Best-effort self-heal: if the compaction write fails, the ghost
      // entries simply re-appear on the next load instead of destroying an
      // otherwise successful read.
      try {
        await writeIndex(ids.filter((id) => !missingIds.includes(id)));
      } catch {
        // Keep the successfully loaded rules.
      }
    }
    return rules;
  }

  const byUpdatedAtDesc = (a, b) =>
    String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''));

  /**
   * Validate, deduplicate/merge, and persist a fix rule.
   * Returns `{ rule, mergeMode }` where mergeMode is 'created' or 'merged'.
   */
  async function upsertRule({
    symptomSignature,
    rootCause,
    remediationSteps,
    sourceIssueKey,
    tags = [],
  }) {
    if (typeof symptomSignature !== 'string') {
      throw new TypeError('symptomSignature must be a string');
    }
    const normalizedSignature = normalizeText(symptomSignature);
    // "Meaningful" means at least one indexable token: an empty string, pure
    // punctuation, or a stopword-only signature can never be matched against
    // a future symptom, so it must not enter the library.
    if (tokenize(symptomSignature).length === 0) {
      throw new TypeError(
        'symptomSignature must contain meaningful text (not only stopwords)',
      );
    }
    if (typeof rootCause !== 'string' || rootCause.trim().length === 0) {
      throw new TypeError('rootCause must be a non-empty string');
    }
    if (!Array.isArray(remediationSteps) || remediationSteps.length === 0) {
      throw new TypeError('remediationSteps must contain at least one step');
    }
    const validatedIssueKey = validateIssueKey(sourceIssueKey);
    const cleanTags = union(
      [],
      Array.isArray(tags) ? tags.filter((tag) => typeof tag === 'string' && tag) : [],
      MAX_TAGS,
    );

    // Deterministic id: same normalized signature always maps to the same
    // rule, which is what makes deduplication automatic. The readable slug
    // comes from the UNSTEMMED normalized signature (tokenize stems, which
    // would churn ids across scoring upgrades) and is stripped to KVS-safe
    // characters ([a-zA-Z0-9._-]) — CJK and other non-ASCII signatures fall
    // back to 'rule' — while the hash anchors uniqueness.
    const safeSlug =
      normalizedSignature
        .split(' ')
        .join('-')
        .replace(ID_SAFE_PATTERN, '')
        .replace(/-+$/, '')
        .slice(0, 40) || 'rule';
    const id = `${safeSlug}-${crypto
      .createHash('sha256')
      .update(normalizedSignature)
      .digest('hex')
      .slice(0, 8)}`;

    const timestamp = now();
    const existing = await kvs.get(ruleKey(id));

    let rule;
    if (existing) {
      const confirmations = (existing.confirmations ?? 0) + 1;
      rule = {
        ...existing,
        rootCause: rootCause.trim(),
        remediationSteps: union(existing.remediationSteps ?? [], remediationSteps, MAX_STEPS),
        tags: union(existing.tags ?? [], cleanTags, MAX_TAGS),
        sourceIssues: union(existing.sourceIssues ?? [], [validatedIssueKey], MAX_SOURCE_ISSUES),
        confirmations,
        confidence: computeConfidence(confirmations),
        updatedAt: timestamp,
      };
    } else {
      rule = {
        id,
        symptomSignature: symptomSignature.trim(),
        normalizedSignature,
        rootCause: rootCause.trim(),
        remediationSteps: union([], remediationSteps, MAX_STEPS),
        tags: cleanTags,
        sourceIssues: [validatedIssueKey],
        hitCount: 0,
        confirmations: 0,
        confidence: computeConfidence(0),
        createdAt: timestamp,
        updatedAt: timestamp,
        lastHitAt: null,
      };
    }

    await kvs.set(ruleKey(id), rule);
    const ids = await readIndex();
    if (!ids.includes(id)) {
      await writeIndex([...ids, id]);
    }
    return { rule, mergeMode: existing ? 'merged' : 'created' };
  }

  /**
   * Score rules against a free-text query and return the best matches.
   *
   * Match score = hybridSimilarity (0.65 * overlapCoefficient + 0.35 *
   * Jaccard over stemmed tokens of the query vs. signature + tags + root
   * cause), plus a small bonus per query token that hits a rule tag
   * (+0.05 each, capped at +0.15). The final score is capped at 1 and
   * rounded to 2 decimals.
   *
   * With `recordHits`, returned rules get their hitCount/lastHitAt bumped —
   * that is how "this rule helped a diagnosis" is tracked over time.
   */
  const TAG_BONUS_PER_HIT = 0.05;
  const TAG_BONUS_MAX = 0.15;

  function scoreRule(queryTokens, rule) {
    const ruleTokens = tokenize(
      `${rule.symptomSignature ?? ''} ${(rule.tags ?? []).join(' ')} ${rule.rootCause ?? ''}`,
    );
    let score = hybridSimilarity(queryTokens, ruleTokens);
    const tagTokenSet = new Set(tokenize((rule.tags ?? []).join(' ')));
    const tagHits = [...new Set(queryTokens)].filter((token) => tagTokenSet.has(token)).length;
    score += Math.min(tagHits * TAG_BONUS_PER_HIT, TAG_BONUS_MAX);
    return Math.min(1, Math.round(score * 100) / 100);
  }

  async function getMatchingRules(query, { limit = DEFAULT_MATCH_LIMIT, recordHits = false } = {}) {
    const rules = await loadAllRules();
    const total = rules.length;

    const queryTokens = tokenize(typeof query === 'string' ? query : '');
    let scored;
    if (queryTokens.length === 0) {
      // No usable query (e.g. an issue with only stopwords): fall back to the
      // most recently updated rules so the agent still sees team knowledge.
      scored = rules.map((rule) => ({ rule, matchScore: 0 }));
    } else {
      scored = rules
        .map((rule) => ({ rule, matchScore: scoreRule(queryTokens, rule) }))
        .filter((entry) => entry.matchScore > 0);
    }

    scored.sort(
      (a, b) =>
        b.matchScore - a.matchScore ||
        (b.rule.confidence ?? 0) - (a.rule.confidence ?? 0) ||
        (b.rule.hitCount ?? 0) - (a.rule.hitCount ?? 0) ||
        byUpdatedAtDesc(a.rule, b.rule),
    );

    const hitAt = now();
    const selected = await Promise.all(
      scored.slice(0, limit).map(async ({ rule, matchScore }) => {
        if (!recordHits) {
          return { ...rule, matchScore };
        }
        const updated = {
          ...rule,
          hitCount: (rule.hitCount ?? 0) + 1,
          lastHitAt: hitAt,
        };
        // Hit counting is best-effort telemetry: a failed counter write must
        // never destroy the already-loaded diagnosis context.
        try {
          await kvs.set(ruleKey(rule.id), updated);
        } catch {
          // Keep the optimistic in-memory result.
        }
        return { ...updated, matchScore };
      }),
    );
    return { rules: selected, total };
  }

  /**
   * List rules with optional filtering. `tag` matches a rule tag exactly;
   * `query` is a case-insensitive substring match over signature, root cause
   * and tags. `stats` always describes the WHOLE library, not the filtered
   * subset, so the agent can report library size even when filtering.
   */
  async function listRules({ query, tag } = {}) {
    const rules = await loadAllRules();
    const sorted = [...rules].sort(byUpdatedAtDesc);
    const stats = {
      totalRules: sorted.length,
      totalHits: sorted.reduce((sum, rule) => sum + (rule.hitCount ?? 0), 0),
    };

    const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
    const tagFilter = typeof tag === 'string' ? tag.trim().toLowerCase() : '';

    const filtered = sorted.filter((rule) => {
      if (tagFilter && !(rule.tags ?? []).includes(tagFilter)) {
        return false;
      }
      if (!needle) {
        return true;
      }
      const haystack =
        `${rule.symptomSignature ?? ''} ${rule.rootCause ?? ''} ${(rule.tags ?? []).join(' ')}`.toLowerCase();
      return haystack.includes(needle);
    });

    return { rules: filtered, stats };
  }

  /** Library-wide statistics: total rule count and total recorded hits. */
  async function getStats() {
    const rules = await loadAllRules();
    return {
      totalRules: rules.length,
      totalHits: rules.reduce((sum, rule) => sum + (rule.hitCount ?? 0), 0),
    };
  }

  /**
   * Render a rule as a Confluence-ready Markdown retrospective block.
   */
  function buildRetrospectiveMarkdown(rule) {
    const lines = [];
    lines.push(`## Resolved: ${rule.symptomSignature}`);
    lines.push('');
    lines.push(`- **Source issues:** ${(rule.sourceIssues ?? []).join(', ')}`);
    lines.push(
      `- **Confidence:** ${Math.round((rule.confidence ?? 0) * 100)}% (confirmed ${rule.confirmations ?? 0} time(s), ${rule.hitCount ?? 0} hit(s))`,
    );
    lines.push(`- **Root cause:** ${rule.rootCause}`);
    lines.push('');
    lines.push('**Remediation steps:**');
    lines.push('');
    (rule.remediationSteps ?? []).forEach((step, index) => {
      lines.push(`${index + 1}. ${step}`);
    });
    if ((rule.tags ?? []).length > 0) {
      lines.push('');
      lines.push(`**Tags:** ${rule.tags.join(', ')}`);
    }
    return lines.join('\n');
  }

  return {
    upsertRule,
    getMatchingRules,
    listRules,
    getStats,
    buildRetrospectiveMarkdown,
  };
}
