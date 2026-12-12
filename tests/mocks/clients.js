/**
 * Shared test doubles for the Jira/Confluence clients. Any provided value
 * that is an Error is thrown by the corresponding call, so tests can script
 * partial outages.
 */

export const ISSUE = {
  key: 'SSP-1',
  summary: 'DB connection timeout on checkout',
  descriptionText: 'checkout service cannot reach database pool',
  status: 'Open',
  issuetype: 'Bug',
  priority: 'High',
  resolution: null,
  labels: ['db'],
  updated: '2026-12-01T00:00:00.000Z',
};

export const COMMENTS = [
  { author: 'Amy', created: '2026-12-02T10:00:00.000Z', bodyText: 'pool exhausted again' },
];

/** Jira double that records its calls. */
export function recordingJira({ issue = ISSUE, comments = COMMENTS, related = [] } = {}) {
  const calls = { fetchIssue: [], fetchComments: [], searchResolvedIssues: [] };
  return {
    calls,
    fetchIssue: async (key) => {
      calls.fetchIssue.push(key);
      if (issue instanceof Error) throw issue;
      return issue;
    },
    fetchComments: async (key) => {
      calls.fetchComments.push(key);
      if (comments instanceof Error) throw comments;
      return comments;
    },
    searchResolvedIssues: async (keywords, opts) => {
      calls.searchResolvedIssues.push({ keywords, opts });
      if (related instanceof Error) throw related;
      return related;
    },
  };
}

/** Confluence double that records its calls. */
export function recordingConfluence({ docs = [] } = {}) {
  const calls = [];
  return {
    calls,
    searchContent: async (keywords) => {
      calls.push(keywords);
      if (docs instanceof Error) throw docs;
      return docs;
    },
  };
}
