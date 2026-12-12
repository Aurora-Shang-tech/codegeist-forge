import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createMockApi } from './mocks/forge-api.js';
import { createConfluenceClient, buildPageCql } from '../src/confluence.js';

describe('buildPageCql', () => {
  test('builds a page-text CQL query from keywords', () => {
    assert.equal(
      buildPageCql(['db timeout', 'pool']),
      'type=page AND (text ~ "db timeout" OR text ~ "pool") ORDER BY lastmodified desc',
    );
  });

  test('escapes quotes inside keyword values', () => {
    assert.equal(
      buildPageCql(['pool "size"']),
      'type=page AND (text ~ "pool \\"size\\"") ORDER BY lastmodified desc',
    );
  });

  test('returns null when there are no keywords', () => {
    assert.equal(buildPageCql([]), null);
    assert.equal(buildPageCql(['   ']), null);
  });

  test('caps the query at 5 keywords', () => {
    const cql = buildPageCql(['kw1', 'kw2', 'kw3', 'kw4', 'kw5', 'kw6']);
    assert.match(cql, /kw1/);
    assert.match(cql, /kw5/);
    assert.doesNotMatch(cql, /kw6/);
  });
});

describe('createConfluenceClient', () => {
  test('searchContent maps results and defaults missing excerpts', async () => {
    const api = createMockApi([
      {
        product: 'confluence',
        url: /\/wiki\/rest\/api\/search/,
        response: {
          status: 200,
          json: {
            results: [
              { content: { id: '111', title: 'Runbook', type: 'page' }, excerpt: 'how to fix' },
              { content: { id: '222', title: 'No excerpt', type: 'page' } },
            ],
          },
        },
      },
    ]);
    const client = createConfluenceClient({ api });

    const docs = await client.searchContent(['db', 'timeout']);

    assert.deepEqual(docs, [
      { id: '111', title: 'Runbook', excerpt: 'how to fix' },
      { id: '222', title: 'No excerpt', excerpt: '' },
    ]);
    assert.ok(api._calls[0].url.startsWith('/wiki/rest/api/search'));
    const cqlParam = decodeURIComponent(api._calls[0].url.split('cql=')[1].split('&')[0]);
    assert.match(cqlParam, /type=page/);
  });

  test('searchContent makes no request without keywords', async () => {
    const api = createMockApi();
    const client = createConfluenceClient({ api });
    const docs = await client.searchContent([]);
    assert.deepEqual(docs, []);
    assert.equal(api._calls.length, 0);
  });

  test('surfaces typed errors on server failure', async () => {
    const api = createMockApi([
      {
        product: 'confluence',
        url: /\/wiki\/rest\/api\/search/,
        response: { status: 500, json: { message: 'Internal error' } },
      },
    ]);
    const client = createConfluenceClient({ api });

    await assert.rejects(client.searchContent(['db']), (error) => {
      assert.equal(error.status, 500);
      assert.equal(error.source, 'confluence');
      assert.match(error.message, /Internal error/);
      return true;
    });
  });
});
