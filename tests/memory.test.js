import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, test } from 'node:test';

import { createMockKvs } from './mocks/kvs.js';
import { normalizeText } from '../src/scoring.js';
import { createMemoryStore } from '../src/memory.js';

const NOW = '2026-12-12T00:00:00.000Z';

/** Shared recipe for the canonical "db connection timeout" rule. */
const TIMEOUT_RULE = {
  symptomSignature: 'DB Connection Timeout!!!',
  rootCause: 'pool exhaustion',
  remediationSteps: ['restart pool', 'raise pool size'],
  sourceIssueKey: 'SSP-1',
  tags: ['db', 'timeout'],
};

/**
 * Same rule id formula the implementation must use. The slug deliberately
 * comes from the UNSTEMMED normalized signature (not tokenize/slugify), so
 * ids stay stable across scoring upgrades and match rules already persisted
 * by earlier deployments.
 */
function expectedId(normalizedSignature) {
  const slug =
    normalizeText(normalizedSignature)
      .split(' ')
      .join('-')
      .replace(/[^a-zA-Z0-9._-]/g, '')
      .replace(/-+$/, '')
      .slice(0, 40) || 'rule';
  return `${slug}-${crypto
    .createHash('sha256')
    .update(normalizedSignature)
    .digest('hex')
    .slice(0, 8)}`;
}

/** Store whose clock advances 1s per call, so updatedAt ordering is testable. */
function createTickingStore() {
  let ticks = 0;
  const kvs = createMockKvs();
  const store = createMemoryStore({
    kvs,
    crypto,
    now: () => new Date(Date.parse(NOW) + ticks++ * 1000).toISOString(),
  });
  return { kvs, store };
}

describe('upsertRule', () => {
  test('creates a new rule with defaults and persists index + item', async () => {
    const kvs = createMockKvs();
    const store = createMemoryStore({ kvs, crypto, now: () => NOW });

    const { rule, mergeMode } = await store.upsertRule(TIMEOUT_RULE);

    assert.equal(mergeMode, 'created');
    assert.equal(rule.id, expectedId('db connection timeout'));
    assert.equal(rule.symptomSignature, 'DB Connection Timeout!!!');
    assert.equal(rule.normalizedSignature, 'db connection timeout');
    assert.equal(rule.rootCause, 'pool exhaustion');
    assert.deepEqual(rule.remediationSteps, ['restart pool', 'raise pool size']);
    assert.deepEqual(rule.tags, ['db', 'timeout']);
    assert.deepEqual(rule.sourceIssues, ['SSP-1']);
    assert.equal(rule.confidence, 0.5);
    assert.equal(rule.confirmations, 0);
    assert.equal(rule.hitCount, 0);
    assert.equal(rule.lastHitAt, null);
    assert.equal(rule.createdAt, NOW);
    assert.equal(rule.updatedAt, NOW);

    const dump = kvs._dump();
    assert.deepEqual(dump['rules:index'], { ids: [rule.id] });
    assert.equal(dump[`rules:item:${rule.id}`].rootCause, 'pool exhaustion');
  });

  test('merges a duplicate signature (same id after normalization)', async () => {
    const kvs = createMockKvs();
    const store = createMemoryStore({ kvs, crypto, now: () => NOW });

    const first = await store.upsertRule(TIMEOUT_RULE);
    const second = await store.upsertRule({
      symptomSignature: 'db connection timeout!!!',
      rootCause: 'connection pool exhaustion',
      remediationSteps: ['raise pool size', 'monitor pool metrics'],
      sourceIssueKey: 'SSP-2',
      tags: ['db'],
    });

    assert.equal(second.mergeMode, 'merged');
    assert.equal(second.rule.id, first.rule.id);
    assert.equal(second.rule.confirmations, 1);
    assert.equal(second.rule.confidence, 0.67);
    assert.equal(second.rule.createdAt, NOW); // original creation time kept
    assert.equal(second.rule.rootCause, 'connection pool exhaustion');
    assert.deepEqual(second.rule.remediationSteps, [
      'restart pool',
      'raise pool size',
      'monitor pool metrics',
    ]);
    assert.deepEqual(second.rule.sourceIssues, ['SSP-1', 'SSP-2']);
    assert.deepEqual(second.rule.tags, ['db', 'timeout']);
  });

  test('confidence grows towards 1 with each confirmation', async () => {
    const kvs = createMockKvs();
    const store = createMemoryStore({ kvs, crypto, now: () => NOW });

    await store.upsertRule(TIMEOUT_RULE);
    await store.upsertRule(TIMEOUT_RULE);
    const third = await store.upsertRule(TIMEOUT_RULE);

    assert.equal(third.rule.confirmations, 2);
    assert.equal(third.rule.confidence, 0.75);
  });

  test('index holds exactly one id after repeated identical upserts', async () => {
    const kvs = createMockKvs();
    const store = createMemoryStore({ kvs, crypto, now: () => NOW });

    await store.upsertRule(TIMEOUT_RULE);
    await store.upsertRule(TIMEOUT_RULE);
    const third = await store.upsertRule(TIMEOUT_RULE);

    assert.deepEqual(kvs._dump()['rules:index'], { ids: [third.rule.id] });
  });

  test('generates KVS-safe ids for CJK signatures (charset + key length)', async () => {
    // CJK tokenizes fine, but the slug must not leak non-[a-zA-Z0-9._-]
    // characters into the KVS key — the validating mock rejects those.
    const kvs = createMockKvs();
    const store = createMemoryStore({ kvs, crypto, now: () => NOW });

    const { rule } = await store.upsertRule({
      symptomSignature: '数据库 连接超时',
      rootCause: 'pool exhaustion',
      remediationSteps: ['restart pool'],
      sourceIssueKey: 'SSP-1',
    });

    assert.match(rule.id, /^[a-zA-Z0-9._-]+$/);
    assert.ok(rule.id.length <= 500 - 'rules:item:'.length);
    assert.deepEqual(kvs._dump()['rules:index'], { ids: [rule.id] });
  });

  test('rejects a stopword-only signature', async () => {
    const store = createMemoryStore({ kvs: createMockKvs(), crypto, now: () => NOW });
    await assert.rejects(
      store.upsertRule({ ...TIMEOUT_RULE, symptomSignature: 'the it is' }),
      TypeError,
    );
  });

  test('rejects a missing sourceIssueKey', async () => {
    const store = createMemoryStore({ kvs: createMockKvs(), crypto, now: () => NOW });
    const { sourceIssueKey, ...withoutIssue } = TIMEOUT_RULE;
    await assert.rejects(store.upsertRule(withoutIssue), TypeError);
  });

  test('propagates storage write failures', async () => {
    const kvs = createMockKvs();
    kvs.failNextSet = true;
    const store = createMemoryStore({ kvs, crypto, now: () => NOW });
    await assert.rejects(store.upsertRule(TIMEOUT_RULE), /KVS write failed/);
  });
});

describe('getMatchingRules', () => {
  async function seedTwoRules() {
    const kvs = createMockKvs();
    const store = createMemoryStore({ kvs, crypto, now: () => NOW });
    const deadlock = await store.upsertRule({
      symptomSignature: 'database deadlocks under load',
      rootCause: 'lock contention',
      remediationSteps: ['add retry', 'shorten transactions'],
      sourceIssueKey: 'SSP-10',
      tags: ['db'],
    });
    const timeout = await store.upsertRule({
      symptomSignature: 'db connection timeout!!!',
      rootCause: 'connection pool exhausted',
      remediationSteps: ['restart pool'],
      sourceIssueKey: 'SSP-11',
      tags: ['db', 'timeout'],
    });
    return { kvs, store, deadlock, timeout };
  }

  test('ranks rules by match score and drops zero-score rules', async () => {
    const { store, timeout } = await seedTwoRules();

    const { rules, total } = await store.getMatchingRules('connection timeout');

    assert.equal(total, 2);
    assert.equal(rules.length, 1); // deadlock rule scores 0 and is excluded
    assert.equal(rules[0].id, timeout.rule.id);
    // hybrid 0.65*1 + 0.35*0.4 = 0.79, +0.05 tag bonus ('timeout') = 0.84
    assert.equal(rules[0].matchScore, 0.84);
  });

  test('a 5-word short title matches a long rule above 0.5; unrelated stays out', async () => {
    const kvs = createMockKvs();
    const store = createMemoryStore({ kvs, crypto, now: () => NOW });
    await store.upsertRule({
      symptomSignature:
        'production redis cluster connection pool exhausted after deployment cache eviction ' +
        'storm caused timeout errors across checkout service and inventory workers requiring ' +
        'restart of redis pool and raising the maximum pool size',
      rootCause: 'pool sizing',
      remediationSteps: ['restart pool'],
      sourceIssueKey: 'SSP-20',
      tags: [],
    });

    const matched = await store.getMatchingRules('production redis pool exhausted error');
    assert.equal(matched.rules.length, 1);
    assert.ok(matched.rules[0].matchScore > 0.5, `got ${matched.rules[0].matchScore}`);

    const unrelated = await store.getMatchingRules('quantum flux capacitor overdue');
    assert.deepEqual(unrelated.rules, []);
    assert.equal(unrelated.total, 1);
  });

  test('returns nothing for a query that matches no rule', async () => {
    const { store } = await seedTwoRules();
    const { rules, total } = await store.getMatchingRules('quantum flux');
    assert.equal(total, 2);
    assert.deepEqual(rules, []);
  });

  test('empty query returns recent rules with matchScore 0', async () => {
    // Ticking clock so the two rules have distinct updatedAt values.
    const ticking = createTickingStore();
    const older = await ticking.store.upsertRule({
      symptomSignature: 'database deadlocks under load',
      rootCause: 'lock contention',
      remediationSteps: ['add retry'],
      sourceIssueKey: 'SSP-10',
      tags: ['db'],
    });
    const newer = await ticking.store.upsertRule({
      symptomSignature: 'db connection timeout!!!',
      rootCause: 'connection pool exhausted',
      remediationSteps: ['restart pool'],
      sourceIssueKey: 'SSP-11',
      tags: ['db', 'timeout'],
    });

    const { rules } = await ticking.store.getMatchingRules('');

    assert.equal(rules.length, 2);
    assert.equal(rules[0].id, newer.rule.id);
    assert.equal(rules[1].id, older.rule.id);
    assert.equal(rules[0].matchScore, 0);
  });

  test('recordHits bumps hitCount and lastHitAt only for returned rules', async () => {
    const { kvs, store, timeout, deadlock } = await seedTwoRules();

    const { rules } = await store.getMatchingRules('connection timeout', {
      recordHits: true,
    });

    assert.equal(rules[0].hitCount, 1);
    assert.equal(rules[0].lastHitAt, NOW);
    const dump = kvs._dump();
    assert.equal(dump[`rules:item:${timeout.rule.id}`].hitCount, 1);
    assert.equal(dump[`rules:item:${timeout.rule.id}`].lastHitAt, NOW);
    assert.equal(dump[`rules:item:${deadlock.rule.id}`].hitCount, 0);
    assert.equal(dump[`rules:item:${deadlock.rule.id}`].lastHitAt, null);
  });

  test('a failed hit-counter write does not destroy the read results', async () => {
    const kvs = createMockKvs();
    const store = createMemoryStore({ kvs, crypto, now: () => NOW });
    await store.upsertRule(TIMEOUT_RULE);

    // The next (and only) write in the recordHits path is the hit bump —
    // make it fail and require the already-loaded rules to survive.
    kvs.failNextSet = true;

    const { rules, total } = await store.getMatchingRules('connection timeout', {
      recordHits: true,
    });

    assert.equal(total, 1);
    assert.equal(rules.length, 1);
    assert.equal(rules[0].hitCount, 1); // optimistic in-memory result kept
  });

  test('a failed index-compaction write does not destroy the read results', async () => {
    const driftId = expectedId('db connection timeout');
    const kvs = createMockKvs({
      'rules:index': { ids: ['ghost', driftId] },
      [`rules:item:${driftId}`]: {
        id: driftId,
        symptomSignature: 'DB Connection Timeout!!!',
        normalizedSignature: 'db connection timeout',
        rootCause: 'pool exhaustion',
        remediationSteps: ['restart pool'],
        tags: ['db'],
        sourceIssues: ['SSP-1'],
        hitCount: 0,
        confirmations: 0,
        confidence: 0.5,
        createdAt: NOW,
        updatedAt: NOW,
        lastHitAt: null,
      },
    });
    const store = createMemoryStore({ kvs, crypto, now: () => NOW });

    // The next (and only) write is the index compaction — make it fail and
    // require the rules read to survive.
    kvs.failNextSet = true;

    const listed = await store.listRules();

    assert.equal(listed.rules.length, 1);
    assert.equal(listed.stats.totalRules, 1);
  });
});

describe('listRules and getStats', () => {
  test('filters by tag and keyword; stats count all rules', async () => {
    const kvs = createMockKvs();
    const store = createMemoryStore({ kvs, crypto, now: () => NOW });
    const deadlock = await store.upsertRule({
      symptomSignature: 'database deadlocks under load',
      rootCause: 'lock contention',
      remediationSteps: ['add retry'],
      sourceIssueKey: 'SSP-10',
      tags: ['db'],
    });
    const timeout = await store.upsertRule({
      symptomSignature: 'db connection timeout!!!',
      rootCause: 'connection pool exhausted',
      remediationSteps: ['restart pool'],
      sourceIssueKey: 'SSP-11',
      tags: ['db', 'timeout'],
    });
    await store.getMatchingRules('connection timeout', { recordHits: true });

    const byTag = await store.listRules({ tag: 'db' });
    assert.equal(byTag.rules.length, 2);
    assert.equal(byTag.stats.totalRules, 2);
    assert.equal(byTag.stats.totalHits, 1);

    const byQuery = await store.listRules({ query: 'pool' });
    assert.equal(byQuery.rules.length, 1);
    assert.equal(byQuery.rules[0].id, timeout.rule.id);
    assert.equal(byQuery.stats.totalRules, 2);

    const unfiltered = await store.listRules();
    assert.equal(unfiltered.rules.length, 2);
    assert.ok(deadlock && timeout); // both seeded rules referenced
  });

  test('empty store yields empty rules and zeroed stats', async () => {
    const store = createMemoryStore({ kvs: createMockKvs(), crypto, now: () => NOW });
    const listed = await store.listRules();
    assert.deepEqual(listed.rules, []);
    assert.deepEqual(listed.stats, { totalRules: 0, totalHits: 0 });
    const matched = await store.getMatchingRules('anything');
    assert.deepEqual(matched, { rules: [], total: 0 });
  });

  test('self-heals index drift when a rule item is missing', async () => {
    const ghostFreeId = expectedId('db connection timeout');
    const kvs = createMockKvs({
      'rules:index': { ids: ['ghost', ghostFreeId] },
      [`rules:item:${ghostFreeId}`]: {
        id: ghostFreeId,
        symptomSignature: 'DB Connection Timeout!!!',
        normalizedSignature: 'db connection timeout',
        rootCause: 'pool exhaustion',
        remediationSteps: ['restart pool'],
        tags: ['db'],
        sourceIssues: ['SSP-1'],
        hitCount: 2,
        confirmations: 1,
        confidence: 0.67,
        createdAt: NOW,
        updatedAt: NOW,
        lastHitAt: null,
      },
    });
    const store = createMemoryStore({ kvs, crypto, now: () => NOW });

    const listed = await store.listRules();

    assert.equal(listed.rules.length, 1); // ghost skipped
    assert.equal(listed.rules[0].id, ghostFreeId);
    assert.equal(listed.stats.totalRules, 1);
    assert.equal(listed.stats.totalHits, 2);
    assert.deepEqual(kvs._dump()['rules:index'], { ids: [ghostFreeId] }); // index compacted
  });
});

describe('buildRetrospectiveMarkdown', () => {
  test('renders a Confluence-ready summary', async () => {
    const store = createMemoryStore({ kvs: createMockKvs(), crypto, now: () => NOW });
    const { rule } = await store.upsertRule(TIMEOUT_RULE);

    const markdown = store.buildRetrospectiveMarkdown(rule);

    assert.match(markdown, /^## Resolved: DB Connection Timeout!!!/);
    assert.match(markdown, /\*\*Source issues:\*\* SSP-1/);
    assert.match(markdown, /\*\*Confidence:\*\* 50%/);
    assert.match(markdown, /\*\*Root cause:\*\* pool exhaustion/);
    assert.match(markdown, /1\. restart pool/);
    assert.match(markdown, /2\. raise pool size/);
    assert.match(markdown, /\*\*Tags:\*\* db, timeout/);
  });

  test('omits the Tags line when the rule has no tags', async () => {
    const store = createMemoryStore({ kvs: createMockKvs(), crypto, now: () => NOW });
    const { rule } = await store.upsertRule({ ...TIMEOUT_RULE, tags: [] });
    const markdown = store.buildRetrospectiveMarkdown(rule);
    assert.doesNotMatch(markdown, /\*\*Tags:\*\*/);
  });
});

describe('mock KVS key validation (mirrors production ForgeKvsError)', () => {
  test('rejects keys containing illegal characters such as "/"', async () => {
    const kvs = createMockKvs();
    await assert.rejects(kvs.set('rules/item/bad/key', { a: 1 }), /must match pattern/);
    await assert.rejects(kvs.get('rules/index/legacy'), /must match pattern/);
  });
});
