import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, test } from 'node:test';

import { createMockKvs } from './mocks/kvs.js';
import { ISSUE, recordingJira, recordingConfluence } from './mocks/clients.js';
import { createMemoryStore } from '../src/memory.js';
import { createContextBuilder } from '../src/context-builder.js';
import { createPanelHandlers } from '../src/panel.js';

const NOW = '2026-12-12T00:00:00.000Z';

function setup({ jira, confluence, memory } = {}) {
  const mem =
    memory ?? createMemoryStore({ kvs: createMockKvs(), crypto, now: () => NOW });
  const builder = createContextBuilder({
    jira: jira ?? recordingJira(),
    confluence: confluence ?? recordingConfluence(),
    memory: mem,
    now: () => NOW,
  });
  const handlers = createPanelHandlers({
    jira: jira ?? recordingJira(),
    memory: mem,
    contextBuilder: builder,
  });
  return { handlers, mem };
}

describe('getPanelData', () => {
  test('returns stats, matched ranked rules, and issue summary', async () => {
    const { handlers, mem } = setup();
    await mem.upsertRule({
      symptomSignature: 'db connection timeout',
      rootCause: 'pool exhaustion',
      remediationSteps: ['restart pool'],
      sourceIssueKey: 'SSP-2',
      tags: ['db'],
    });

    const result = await handlers.getPanelData({ issueKey: 'SSP-1' });

    assert.equal(result.success, true);
    assert.equal(result.issueKey, 'SSP-1');
    assert.equal(result.summary, ISSUE.summary);
    assert.equal(result.stats.totalRules, 1);
    assert.equal(result.stats.totalHits, 1); // context builder records the hit
    assert.equal(result.rules.length, 1);
    assert.ok(result.rules[0].matchScore > 0.5);
    assert.deepEqual(result.degraded, []);
  });

  test('an issue fetch failure degrades instead of failing the panel', async () => {
    const { handlers } = setup({
      jira: recordingJira({ issue: new Error('Jira API 404 for issue SSP-404') }),
    });

    const result = await handlers.getPanelData({ issueKey: 'SSP-404' });

    assert.equal(result.success, true);
    assert.equal(result.summary, null);
    assert.deepEqual(result.rules, []);
    assert.ok(result.degraded.some((d) => d.source === 'issue'));
  });

  test('a memory stats failure degrades but keeps the context', async () => {
    // A real store whose getStats is broken: rule matching still works, only
    // the stats readout degrades.
    const real = createMemoryStore({ kvs: createMockKvs(), crypto, now: () => NOW });
    const failingMemory = {
      ...real,
      getStats: async () => {
        throw new Error('KVS read failed');
      },
    };
    const { handlers } = setup({ memory: failingMemory });

    const result = await handlers.getPanelData({ issueKey: 'SSP-1' });

    assert.equal(result.success, true);
    assert.deepEqual(result.stats, { totalRules: 0, totalHits: 0 });
    assert.ok(result.degraded.some((d) => d.source === 'memory-stats'));
  });

  test('rejects a malformed issue key', async () => {
    const { handlers } = setup();
    const result = await handlers.getPanelData({ issueKey: 'bad key' });
    assert.equal(result.success, false);
    assert.match(result.error.message, /issueKey/);
  });
});

describe('recordFixRule', () => {
  test('derives the symptom signature from the issue and persists the rule', async () => {
    const { handlers } = setup();

    const result = await handlers.recordFixRule({
      issueKey: 'SSP-1',
      rootCause: 'stale connection pool',
      remediationSteps: 'restart pool\nraise size',
      tags: 'db, timeout',
    });

    assert.equal(result.success, true);
    assert.equal(result.mergeMode, 'created');
    assert.equal(
      result.rule.symptomSignature,
      'DB connection timeout on checkout checkout service cannot reach database pool',
    );
    assert.deepEqual(result.rule.remediationSteps, ['restart pool', 'raise size']);
    assert.deepEqual(result.rule.tags, ['db', 'timeout']);
    assert.deepEqual(result.rule.sourceIssues, ['SSP-1']);
    assert.match(result.retrospectiveMarkdown, /^## Resolved: /);
  });

  test('rejects empty remediation steps before touching storage', async () => {
    const { handlers } = setup();
    const result = await handlers.recordFixRule({
      issueKey: 'SSP-1',
      rootCause: 'x',
      remediationSteps: '   ',
    });
    assert.equal(result.success, false);
    assert.match(result.error.message, /remediationSteps/);
  });

  test('surfaces a structured error when the issue cannot be fetched', async () => {
    const { handlers } = setup({
      jira: recordingJira({ issue: new Error('Jira API 500 for issue SSP-1') }),
    });
    const result = await handlers.recordFixRule({
      issueKey: 'SSP-1',
      rootCause: 'x',
      remediationSteps: 'step one',
    });
    assert.equal(result.success, false);
    assert.match(result.error.message, /Jira API 500/);
  });
});
