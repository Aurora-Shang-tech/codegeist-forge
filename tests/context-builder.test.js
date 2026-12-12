import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, test } from 'node:test';

import { createMockKvs } from './mocks/kvs.js';
import { ISSUE, COMMENTS, recordingJira, recordingConfluence } from './mocks/clients.js';
import { createMemoryStore } from '../src/memory.js';
import { createContextBuilder } from '../src/context-builder.js';

const NOW = '2026-12-12T00:00:00.000Z';

/** Real memory store over an in-memory KVS, with an optional getMatchingRules spy. */
function makeMemory() {
  const store = createMemoryStore({ kvs: createMockKvs(), crypto, now: () => NOW });
  let seen;
  const spy = {
    getMatchingRules: async (query, options) => {
      seen = { query, options };
      return store.getMatchingRules(query, options);
    },
  };
  return { store, spy, seen: () => seen };
}

describe('buildDiagnosticContext', () => {
  test('happy path: full context with ranked memory rules', async () => {
    const jira = recordingJira({
      related: [{ key: 'SSP-9', summary: 'DB connection timeout', status: 'Closed', resolution: 'Fixed' }],
    });
    const confluence = recordingConfluence({ docs: [{ id: '111', title: 'Runbook', excerpt: 'restart pool' }] });
    const memory = makeMemory();
    await memory.store.upsertRule({
      symptomSignature: 'db connection timeout',
      rootCause: 'pool exhaustion',
      remediationSteps: ['restart pool'],
      sourceIssueKey: 'SSP-2',
      tags: ['db'],
    });
    const builder = createContextBuilder({ jira, confluence, memory: memory.spy, now: () => NOW });

    const context = await builder.buildDiagnosticContext('SSP-1');

    assert.equal(context.success, true);
    assert.deepEqual(context.issue, ISSUE);
    assert.deepEqual(context.comments, COMMENTS);
    // keyTerms of summary + description + comment text, capped at 6
    // (tokenize applies lightweight stemming: connection → connect)
    assert.deepEqual(context.derivedKeywords, [
      'checkout',
      'pool',
      'db',
      'connect',
      'timeout',
      'service',
    ]);
    assert.deepEqual(context.relatedResolvedIssues, [
      { key: 'SSP-9', summary: 'DB connection timeout', status: 'Closed', resolution: 'Fixed' },
    ]);
    assert.deepEqual(context.relatedConfluenceDocs, [
      { id: '111', title: 'Runbook', excerpt: 'restart pool' },
    ]);
    assert.equal(context.memoryRules.length, 1);
    assert.equal(context.memoryRules[0].rootCause, 'pool exhaustion');
    assert.ok(context.memoryRules[0].matchScore > 0.3);
    assert.deepEqual(Object.keys(context.memoryRules[0]).sort(), [
      'confidence',
      'hitCount',
      'id',
      'matchScore',
      'remediationSteps',
      'rootCause',
      'sourceIssues',
      'symptomSignature',
    ]);
    assert.deepEqual(context.degraded, []);
    assert.equal(context.generatedAt, NOW);
  });

  test('memory is queried with the derived keywords and hit recording on', async () => {
    const jira = recordingJira();
    const confluence = recordingConfluence();
    const memory = makeMemory();
    const builder = createContextBuilder({ jira, confluence, memory: memory.spy, now: () => NOW });

    await builder.buildDiagnosticContext('SSP-1');

    assert.equal(memory.seen().query, 'checkout pool db connect timeout service');
    assert.deepEqual(memory.seen().options, { limit: 5, recordHits: true });
    assert.ok(jira.calls.searchResolvedIssues[0].opts.excludeKey === 'SSP-1');
  });

  test('Confluence failure degrades the section instead of failing the action', async () => {
    const jira = recordingJira();
    const confluence = recordingConfluence({ docs: new Error('boom') });
    const memory = makeMemory();
    const builder = createContextBuilder({ jira, confluence, memory: memory.spy, now: () => NOW });

    const context = await builder.buildDiagnosticContext('SSP-1');

    assert.deepEqual(context.relatedConfluenceDocs, []);
    assert.deepEqual(context.degraded, [{ source: 'confluence', error: 'boom' }]);
    assert.equal(context.success, true);
    assert.deepEqual(context.issue, ISSUE);
    assert.deepEqual(context.relatedResolvedIssues.length > 0, false);
  });

  test('comments failure degrades comments and keywords come from the issue only', async () => {
    const jira = recordingJira({ comments: new Error('comments down') });
    const confluence = recordingConfluence();
    const memory = makeMemory();
    const builder = createContextBuilder({ jira, confluence, memory: memory.spy, now: () => NOW });

    const context = await builder.buildDiagnosticContext('SSP-1');

    assert.deepEqual(context.comments, []);
    assert.ok(context.degraded.some((d) => d.source === 'jira:comments'));
    assert.deepEqual(context.derivedKeywords, [
      'checkout',
      'db',
      'connect',
      'timeout',
      'service',
      'cannot',
    ]);
  });

  test('issue fetch failure propagates (adapter turns it into success:false)', async () => {
    const jira = recordingJira({ issue: new Error('Jira API 404 for issue SSP-404') });
    const builder = createContextBuilder({
      jira,
      confluence: recordingConfluence(),
      memory: makeMemory().spy,
      now: () => NOW,
    });
    await assert.rejects(builder.buildDiagnosticContext('SSP-404'), /SSP-404/);
  });

  test('memory failure degrades the memory section instead of failing the action', async () => {
    const jira = recordingJira();
    const confluence = recordingConfluence();
    const failingMemory = {
      getMatchingRules: async () => {
        throw new Error('KVS read failed');
      },
    };
    const builder = createContextBuilder({ jira, confluence, memory: failingMemory, now: () => NOW });

    const context = await builder.buildDiagnosticContext('SSP-1');

    assert.deepEqual(context.memoryRules, []);
    assert.deepEqual(context.degraded, [{ source: 'memory', error: 'KVS read failed' }]);
    assert.equal(context.success, true);
  });
});
