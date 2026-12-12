import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  normalizeText,
  tokenize,
  keyTerms,
  jaccardSimilarity,
  overlapCoefficient,
  hybridSimilarity,
  slugify,
} from '../src/scoring.js';

describe('normalizeText', () => {
  test('lowercases, strips punctuation, and collapses whitespace', () => {
    assert.equal(normalizeText('  DB **Connection** Failed!! '), 'db connection failed');
  });

  test('preserves unicode letters and digits', () => {
    assert.equal(normalizeText('数据库 连接超时'), '数据库 连接超时');
  });
});

describe('tokenize', () => {
  test('drops stopwords and punctuation, stems suffixes, keeps duplicates', () => {
    assert.deepEqual(tokenize('The DB connection failed; retry DB!'), [
      'db',
      'connect',
      'fail',
      'retry',
      'db',
    ]);
  });

  test('keeps unicode terms as tokens without Latin stemming', () => {
    assert.deepEqual(tokenize('数据库 连接超时'), ['数据库', '连接超时']);
  });

  test('throws TypeError on non-string input', () => {
    assert.throws(() => tokenize(null), TypeError);
  });
});

describe('tokenize lightweight stemming', () => {
  test('unifies the exhausted/exhaustion pair', () => {
    assert.deepEqual(tokenize('exhausted exhaustion'), ['exhaust', 'exhaust']);
  });

  test('unifies plural and singular (connections/connection, timeouts/timeout)', () => {
    assert.deepEqual(tokenize('connections connection timeouts timeout'), [
      'connect',
      'connect',
      'timeout',
      'timeout',
    ]);
  });

  test('handles ies/es plurals and doubled consonants', () => {
    assert.deepEqual(tokenize('studies classes running stopped apis'), [
      'study',
      'class',
      'run',
      'stop',
      'api',
    ]);
  });

  test('leaves short and non-suffixed tokens untouched', () => {
    assert.deepEqual(tokenize('db api pool redis max'), ['db', 'api', 'pool', 'redi', 'max']);
  });
});

describe('keyTerms', () => {
  test('ranks by frequency then first occurrence and caps at maxTerms', () => {
    assert.deepEqual(keyTerms('db db db timeout timeout disk', 2), ['db', 'timeout']);
  });

  test('returns empty array when every token is a stopword', () => {
    assert.deepEqual(keyTerms('the it is', 5), []);
  });

  test('defaults to 8 terms', () => {
    const text = Array.from({ length: 12 }, (_, i) => `term${i}`).join(' ');
    assert.equal(keyTerms(text).length, 8);
  });
});

describe('jaccardSimilarity', () => {
  test('identical token sets score 1', () => {
    assert.equal(jaccardSimilarity(['a', 'b'], ['a', 'b']), 1);
  });

  test('disjoint token sets score 0', () => {
    assert.equal(jaccardSimilarity(['a'], ['b']), 0);
  });

  test('two empty token sets score 0', () => {
    assert.equal(jaccardSimilarity([], []), 0);
  });

  test('partial overlap scores intersection over union', () => {
    assert.equal(jaccardSimilarity(['a', 'b', 'c'], ['a', 'b']), 2 / 3);
  });
});

describe('overlapCoefficient', () => {
  test('fully contained smaller set scores 1 (short query in long rule)', () => {
    assert.equal(overlapCoefficient(['a', 'b'], ['a', 'b', 'c', 'd', 'e']), 1);
  });

  test('partial overlap scores intersection over the smaller set size', () => {
    assert.equal(overlapCoefficient(['a', 'b', 'c'], ['a', 'b', 'd']), 2 / 3);
  });

  test('disjoint or empty sets score 0', () => {
    assert.equal(overlapCoefficient(['a'], ['b']), 0);
    assert.equal(overlapCoefficient([], ['a']), 0);
    assert.equal(overlapCoefficient([], []), 0);
  });
});

describe('hybridSimilarity (0.65 * overlap + 0.35 * jaccard)', () => {
  test('identical sets score 1', () => {
    assert.ok(Math.abs(hybridSimilarity(['a', 'b'], ['a', 'b']) - 1) < 1e-9);
  });

  test('subset query against a long rule stays high', () => {
    // overlap 1.0, jaccard 2/5 → 0.65 + 0.35 * 0.4 = 0.79
    assert.ok(Math.abs(hybridSimilarity(['a', 'b'], ['a', 'b', 'c', 'd', 'e']) - 0.79) < 1e-9);
  });

  test('disjoint sets score 0', () => {
    assert.equal(hybridSimilarity(['a', 'b'], ['c', 'd']), 0);
  });

  test('empty sets score 0', () => {
    assert.equal(hybridSimilarity([], []), 0);
  });
});

describe('short-title recall (production scenario CX-11 vs CX-9)', () => {
  const LONG_RULE_TEXT =
    'production redis cluster connection pool exhausted after deployment cache eviction storm ' +
    'caused timeout errors across checkout service and inventory workers requiring restart of ' +
    'redis pool and raising the maximum pool size';

  test('a 5-word short title matching a 25-word rule scores above 0.5', () => {
    const score = hybridSimilarity(
      tokenize('production redis pool exhausted error'),
      tokenize(LONG_RULE_TEXT),
    );
    assert.ok(score > 0.5, `expected score > 0.5, got ${score}`);
  });

  test('an unrelated short title scores below 0.3', () => {
    const score = hybridSimilarity(
      tokenize('quantum flux capacitor overdue unicorn'),
      tokenize(LONG_RULE_TEXT),
    );
    assert.ok(score < 0.3, `expected score < 0.3, got ${score}`);
  });
});

describe('slugify', () => {
  test('joins stemmed normalized tokens with dashes', () => {
    assert.equal(slugify('DB Connection Timeout!!!'), 'db-connect-timeout');
  });

  test('empty text yields empty slug', () => {
    assert.equal(slugify('  '), '');
  });

  test('truncates to maxLength without a trailing dash', () => {
    // 'alpha-beta-gamma-delta'.slice(0, 11) === 'alpha-beta-'; the trailing
    // dash is stripped. (Tokens shorter than 2 chars are dropped by design,
    // so single letters cannot be used here.)
    assert.equal(slugify('alpha beta gamma delta', 11), 'alpha-beta');
  });
});
