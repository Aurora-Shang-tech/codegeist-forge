import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// Imports the REAL src/index.js — the real @forge/api and @forge/kvs modules
// must load cleanly in plain Node. No network or storage is touched: every
// asserted path fails in input validation before any client is used.
import {
  analyzeIssueContext,
  recordResolutionRule,
  listMemoryRules,
  issuePanelHandler,
} from '../src/index.js';

describe('Forge adapter handlers', () => {
  test('exports the three Rovo action handlers as functions', () => {
    assert.equal(typeof analyzeIssueContext, 'function');
    assert.equal(typeof recordResolutionRule, 'function');
    assert.equal(typeof listMemoryRules, 'function');
  });

  test('exports the issue panel resolver dispatcher', () => {
    // @forge/resolver's getDefinitions() returns a single callable that
    // dispatches invoke('getPanelData' | 'recordFixRule') by name.
    assert.equal(typeof issuePanelHandler, 'function');
  });

  test('analyzeIssueContext rejects a malformed issue key without touching Jira', async () => {
    const result = await analyzeIssueContext({ issueKey: 'bad key' });
    assert.equal(result.success, false);
    assert.equal(result.error.type, 'TypeError');
    assert.match(result.error.message, /issueKey/);
  });

  test('analyzeIssueContext rejects a missing payload', async () => {
    const result = await analyzeIssueContext(undefined);
    assert.equal(result.success, false);
  });

  test('recordResolutionRule rejects empty remediation steps without touching storage', async () => {
    const result = await recordResolutionRule({
      symptomSignature: 'api returns 503 after deploy',
      rootCause: 'stale connection pool',
      remediationSteps: '   ',
      sourceIssueKey: 'SSP-1',
    });
    assert.equal(result.success, false);
    assert.match(result.error.message, /remediationSteps/);
  });

  test('recordResolutionRule rejects a missing symptom signature', async () => {
    const result = await recordResolutionRule({
      symptomSignature: '',
      rootCause: 'x',
      remediationSteps: 'step one',
      sourceIssueKey: 'SSP-1',
    });
    assert.equal(result.success, false);
  });

  test('listMemoryRules accepts an empty payload (all-optional inputs)', async () => {
    // This path DOES hit storage; in the Forge runtime that is Forge KVS, but
    // a bare Node import has no storage backend, so the handler must fail
    // gracefully with a structured error instead of crashing the action.
    const result = await listMemoryRules({});
    assert.equal(typeof result.success, 'boolean');
    if (result.success === false) {
      assert.ok(result.error && typeof result.error.message === 'string');
    } else {
      assert.deepEqual(result.stats, { totalRules: 0, totalHits: 0 });
      assert.deepEqual(result.rules, []);
    }
  });
});
