/**
 * ContextHeal — Jira REST client.
 *
 * Thin wrapper around `api.asUser().requestJira(...)`. Using `.asUser()` means
 * every request runs with the invoking user's own Jira permissions, so users
 * can never read issues they cannot see (per AGENTS.md security guidance).
 *
 * The client maps verbose ADF (Atlassian Document Format) payloads down to
 * plain strings and adds typed errors (`status`, `source`) so the orchestrator
 * can degrade gracefully.
 */

import { route } from '@forge/api';

/**
 * Extract plain text from an ADF document (Jira API v3 returns descriptions
 * and comments as ADF JSON). Walks the node tree and joins every text node
 * with a single space; formatting nodes like hardBreak contribute nothing.
 */
export function extractAdfText(node) {
  if (!node || typeof node !== 'object') {
    return '';
  }
  const parts = [];
  const visit = (current) => {
    if (!current || typeof current !== 'object') {
      return;
    }
    if (typeof current.text === 'string') {
      parts.push(current.text);
      return;
    }
    if (Array.isArray(current.content)) {
      current.content.forEach(visit);
    }
  };
  visit(node);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** Escape a keyword for safe use inside a quoted JQL string value. */
const escapeJqlValue = (value) =>
  value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/**
 * Build the JQL used to find similar RESOLVED issues for a set of keywords.
 * Returns null when no usable keyword remains, so callers can skip the API
 * call entirely.
 */
export function buildResolvedIssuesJql(keywords) {
  const terms = (Array.isArray(keywords) ? keywords : [])
    .filter((keyword) => typeof keyword === 'string' && keyword.trim().length > 0)
    .slice(0, 5)
    .map((keyword) => escapeJqlValue(keyword.trim()));
  if (terms.length === 0) {
    return null;
  }
  const clauses = terms.map((term) => `text ~ "${term}"`).join(' OR ');
  return `resolution is not EMPTY AND (${clauses}) ORDER BY updated DESC`;
}

export function createJiraClient({ api }) {
  if (!api || typeof api.asUser !== 'function') {
    throw new TypeError('createJiraClient requires an @forge/api instance');
  }

  /**
   * Await a product REST response and either return the parsed body or throw
   * a typed error carrying `status` and `source: 'jira'`. A failing body is
   * inspected for `errorMessages` to give the agent a useful hint; an
   * unreadable body still produces a typed error instead of a crash.
   */
  async function toData(responsePromise, label) {
    const response = await responsePromise;
    if (!response.ok) {
      let detail = '';
      try {
        const body = await response.json();
        const messages = body?.errorMessages ?? body?.message ?? '';
        detail = Array.isArray(messages) ? messages.join('; ') : String(messages);
      } catch {
        // Body unreadable — fall through with an empty detail.
      }
      throw Object.assign(
        new Error(`Jira API ${response.status} for ${label}${detail ? `: ${detail}` : ''}`),
        { status: response.status, source: 'jira' },
      );
    }
    try {
      return await response.json();
    } catch {
      throw Object.assign(
        new Error(`Jira API returned an unreadable body for ${label}`),
        { status: response.status, source: 'jira' },
      );
    }
  }

  /** Fetch one issue with the fields ContextHeal needs, mapped to plain data. */
  async function fetchIssue(issueKey) {
    const body = await toData(
      api.asUser().requestJira(
        route`/rest/api/3/issue/${issueKey}?fields=summary,description,status,issuetype,priority,labels,created,updated,resolution`,
      ),
      `issue ${issueKey}`,
    );
    const fields = body.fields ?? {};
    return {
      key: body.key ?? issueKey,
      summary: fields.summary ?? '',
      descriptionText: extractAdfText(fields.description),
      status: fields.status?.name ?? null,
      issuetype: fields.issuetype?.name ?? null,
      priority: fields.priority?.name ?? null,
      resolution: fields.resolution?.name ?? null,
      labels: fields.labels ?? [],
      updated: fields.updated ?? null,
    };
  }

  /** Fetch the most recent comments of an issue, mapped to plain data. */
  async function fetchComments(issueKey, { maxResults = 20 } = {}) {
    const body = await toData(
      api.asUser().requestJira(
        route`/rest/api/3/issue/${issueKey}/comment?maxResults=${maxResults}&orderBy=-created`,
      ),
      `comments for ${issueKey}`,
    );
    return (body.comments ?? []).map((comment) => ({
      author: comment.author?.displayName ?? 'unknown',
      created: comment.created ?? null,
      bodyText: extractAdfText(comment.body),
    }));
  }

  /**
   * Search for similar resolved issues by keywords. The current issue is
   * filtered out so the agent does not mistake it for prior art. Returns []
   * (without any API call) when no keywords are usable.
   */
  async function searchResolvedIssues(keywords, { excludeKey, maxResults = 10 } = {}) {
    const jql = buildResolvedIssuesJql(keywords);
    if (!jql) {
      return [];
    }
    const body = await toData(
      api.asUser().requestJira(
        route`/rest/api/3/search/jql?jql=${jql}&fields=key,summary,status,resolution&maxResults=${maxResults}`,
      ),
      'related resolved issues',
    );
    return (body.issues ?? [])
      .filter((issue) => !excludeKey || issue.key !== excludeKey)
      .map((issue) => ({
        key: issue.key,
        summary: issue.fields?.summary ?? '',
        status: issue.fields?.status?.name ?? null,
        resolution: issue.fields?.resolution?.name ?? null,
      }));
  }

  return { fetchIssue, fetchComments, searchResolvedIssues };
}
