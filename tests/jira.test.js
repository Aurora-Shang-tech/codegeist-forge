import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createMockApi } from './mocks/forge-api.js';
import { createJiraClient, extractAdfText, buildResolvedIssuesJql } from '../src/jira.js';

const ADF_DOC = {
  type: 'doc',
  version: 1,
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'DB' },
        { type: 'text', text: 'down' },
      ],
    },
    {
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'pool' }] },
          ],
        },
      ],
    },
  ],
};

describe('extractAdfText', () => {
  test('walks nested ADF nodes and joins text with spaces', () => {
    assert.equal(extractAdfText(ADF_DOC), 'DB down pool');
  });

  test('returns empty string for missing input', () => {
    assert.equal(extractAdfText(undefined), '');
    assert.equal(extractAdfText(null), '');
  });

  test('returns empty string for nodes without any text', () => {
    assert.equal(extractAdfText({ type: 'paragraph', content: [{ type: 'hardBreak' }] }), '');
  });
});

describe('buildResolvedIssuesJql', () => {
  test('builds a resolved-issues JQL query from keywords', () => {
    assert.equal(
      buildResolvedIssuesJql(['db timeout', 'pool']),
      'resolution is not EMPTY AND (text ~ "db timeout" OR text ~ "pool") ORDER BY updated DESC',
    );
  });

  test('escapes quotes and backslashes inside keyword values', () => {
    assert.equal(
      buildResolvedIssuesJql(['pool "size"']),
      'resolution is not EMPTY AND (text ~ "pool \\"size\\"") ORDER BY updated DESC',
    );
  });

  test('returns null when there are no keywords', () => {
    assert.equal(buildResolvedIssuesJql([]), null);
    assert.equal(buildResolvedIssuesJql(['   ']), null);
  });

  test('caps the query at 5 keywords', () => {
    const jql = buildResolvedIssuesJql(['kw1', 'kw2', 'kw3', 'kw4', 'kw5', 'kw6']);
    assert.match(jql, /kw1/);
    assert.match(jql, /kw5/);
    assert.doesNotMatch(jql, /kw6/);
  });
});

describe('createJiraClient', () => {
  test('fetchIssue maps fields and extracts description text', async () => {
    const api = createMockApi([
      {
        product: 'jira',
        url: /\/rest\/api\/3\/issue\/SSP-1\?/,
        response: {
          status: 200,
          json: {
            key: 'SSP-1',
            fields: {
              summary: 'DB down',
              description: ADF_DOC,
              status: { name: 'Open' },
              issuetype: { name: 'Bug' },
              priority: { name: 'High' },
              labels: ['db'],
              updated: '2026-12-01T00:00:00.000Z',
              resolution: null,
            },
          },
        },
      },
    ]);
    const client = createJiraClient({ api });

    const issue = await client.fetchIssue('SSP-1');

    assert.deepEqual(issue, {
      key: 'SSP-1',
      summary: 'DB down',
      descriptionText: 'DB down pool',
      status: 'Open',
      issuetype: 'Bug',
      priority: 'High',
      resolution: null,
      labels: ['db'],
      updated: '2026-12-01T00:00:00.000Z',
    });
    assert.match(api._calls[0].url, /\/rest\/api\/3\/issue\/SSP-1\?/);
  });

  test('fetchComments maps comments to plain text entries', async () => {
    const api = createMockApi([
      {
        product: 'jira',
        url: /\/rest\/api\/3\/issue\/SSP-1\/comment/,
        response: {
          status: 200,
          json: {
            comments: [
              {
                author: { displayName: 'Amy' },
                created: '2026-12-02T10:00:00.000Z',
                body: ADF_DOC,
              },
            ],
          },
        },
      },
    ]);
    const client = createJiraClient({ api });

    const comments = await client.fetchComments('SSP-1');

    assert.deepEqual(comments, [
      { author: 'Amy', created: '2026-12-02T10:00:00.000Z', bodyText: 'DB down pool' },
    ]);
    assert.match(api._calls[0].url, /\/rest\/api\/3\/issue\/SSP-1\/comment\?maxResults=20/);
  });

  test('searchResolvedIssues excludes the current issue and decodes JQL', async () => {
    const api = createMockApi([
      {
        product: 'jira',
        url: /\/rest\/api\/3\/search\/jql/,
        response: {
          status: 200,
          json: {
            issues: [
              { key: 'SSP-1', fields: { summary: 'current', status: { name: 'Open' }, resolution: null } },
              { key: 'SSP-2', fields: { summary: 'past', status: { name: 'Closed' }, resolution: { name: 'Fixed' } } },
            ],
          },
        },
      },
    ]);
    const client = createJiraClient({ api });

    const related = await client.searchResolvedIssues(['db', 'timeout'], { excludeKey: 'SSP-1' });

    assert.deepEqual(related, [
      { key: 'SSP-2', summary: 'past', status: 'Closed', resolution: 'Fixed' },
    ]);
    const url = api._calls[0].url;
    assert.ok(url.startsWith('/rest/api/3/search/jql'));
    const jqlParam = decodeURIComponent(url.split('jql=')[1].split('&')[0]);
    assert.match(jqlParam, /resolution is not EMPTY/);
    assert.match(jqlParam, /text ~ "db"/);
  });

  test('searchResolvedIssues makes no request without keywords', async () => {
    const api = createMockApi();
    const client = createJiraClient({ api });
    const related = await client.searchResolvedIssues([]);
    assert.deepEqual(related, []);
    assert.equal(api._calls.length, 0);
  });

  test('surfaces typed errors on auth failure', async () => {
    const api = createMockApi([
      {
        product: 'jira',
        url: /\/rest\/api\/3\/issue\/SSP-401\?/,
        response: { status: 401, json: { errorMessages: ['Unauthorized'] } },
      },
    ]);
    const client = createJiraClient({ api });

    await assert.rejects(client.fetchIssue('SSP-401'), (error) => {
      assert.equal(error.status, 401);
      assert.equal(error.source, 'jira');
      assert.match(error.message, /Unauthorized/);
      return true;
    });
  });

  test('surfaces typed errors when the response body is unreadable', async () => {
    const api = createMockApi([
      {
        product: 'jira',
        url: /\/rest\/api\/3\/issue\/SSP-502\?/,
        response: { status: 502 },
        malformedJson: true,
      },
    ]);
    const client = createJiraClient({ api });

    await assert.rejects(client.fetchIssue('SSP-502'), (error) => {
      assert.equal(error.status, 502);
      assert.equal(error.source, 'jira');
      return true;
    });
  });
});
