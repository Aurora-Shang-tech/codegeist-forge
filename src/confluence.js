/**
 * ContextHeal — Confluence search client.
 *
 * Thin wrapper around `api.asUser().requestConfluence(...)` (user permissions
 * apply, per AGENTS.md). Only what the diagnostic context needs: find pages
 * related to the current symptom and return id/title/excerpt.
 */

import { route } from '@forge/api';

/** Escape a keyword for safe use inside a quoted CQL string value. */
const escapeCqlValue = (value) =>
  value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/**
 * Build the CQL used to find related Confluence pages for a set of keywords.
 * Returns null when no usable keyword remains, so callers can skip the API
 * call entirely.
 */
export function buildPageCql(keywords) {
  const terms = (Array.isArray(keywords) ? keywords : [])
    .filter((keyword) => typeof keyword === 'string' && keyword.trim().length > 0)
    .slice(0, 5)
    .map((keyword) => escapeCqlValue(keyword.trim()));
  if (terms.length === 0) {
    return null;
  }
  const clauses = terms.map((term) => `text ~ "${term}"`).join(' OR ');
  return `type=page AND (${clauses}) ORDER BY lastmodified desc`;
}

export function createConfluenceClient({ api }) {
  if (!api || typeof api.asUser !== 'function') {
    throw new TypeError('createConfluenceClient requires an @forge/api instance');
  }

  /** Same typed-error pattern as the Jira client, with source 'confluence'. */
  async function toData(responsePromise, label) {
    const response = await responsePromise;
    if (!response.ok) {
      let detail = '';
      try {
        const body = await response.json();
        const messages = body?.message ?? body?.errorMessages ?? '';
        detail = Array.isArray(messages) ? messages.join('; ') : String(messages);
      } catch {
        // Body unreadable — fall through with an empty detail.
      }
      throw Object.assign(
        new Error(`Confluence API ${response.status} for ${label}${detail ? `: ${detail}` : ''}`),
        { status: response.status, source: 'confluence' },
      );
    }
    try {
      return await response.json();
    } catch {
      throw Object.assign(
        new Error(`Confluence API returned an unreadable body for ${label}`),
        { status: response.status, source: 'confluence' },
      );
    }
  }

  /**
   * Search Confluence pages related to the given keywords. Returns [] (with
   * no API call) when no keywords are usable.
   */
  async function searchContent(keywords, { maxResults = 10 } = {}) {
    const cql = buildPageCql(keywords);
    if (!cql) {
      return [];
    }
    const body = await toData(
      api.asUser().requestConfluence(
        route`/wiki/rest/api/search?cql=${cql}&limit=${maxResults}`,
      ),
      'related documentation',
    );
    return (body.results ?? []).map((result) => ({
      id: result.content?.id ?? null,
      title: result.content?.title ?? '',
      excerpt: result.excerpt ?? '',
    }));
  }

  return { searchContent };
}
