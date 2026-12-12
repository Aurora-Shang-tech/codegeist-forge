import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  validateIssueKey,
  validateNonEmpty,
  splitSteps,
  sanitizeTags,
  validateOptionalQuery,
} from '../src/validation.js';

describe('validateIssueKey', () => {
  test('normalizes lowercase keys to uppercase', () => {
    assert.equal(validateIssueKey('ssp-101'), 'SSP-101');
  });

  test('trims surrounding whitespace', () => {
    assert.equal(validateIssueKey('  ABC-7  '), 'ABC-7');
  });

  test('accepts single-letter project keys', () => {
    assert.equal(validateIssueKey('k-1'), 'K-1');
  });

  test('rejects keys without a dash', () => {
    assert.throws(() => validateIssueKey('ABC 123'), TypeError);
  });

  test('rejects keys without a number', () => {
    assert.throws(() => validateIssueKey('ABC-'), TypeError);
  });

  test('rejects empty strings', () => {
    assert.throws(() => validateIssueKey(''), TypeError);
  });

  test('rejects non-string input', () => {
    assert.throws(() => validateIssueKey(42), TypeError);
  });
});

describe('validateNonEmpty', () => {
  test('trims valid values', () => {
    assert.equal(validateNonEmpty('  x  ', 'symptomSignature', 500), 'x');
  });

  test('rejects whitespace-only values', () => {
    assert.throws(() => validateNonEmpty('   ', 'symptomSignature', 500), TypeError);
  });

  test('rejects values over the maximum length', () => {
    const tooLong = 'a'.repeat(501);
    assert.throws(() => validateNonEmpty(tooLong, 'symptomSignature', 500), TypeError);
  });

  test('accepts values exactly at the maximum length', () => {
    const atLimit = 'a'.repeat(500);
    assert.equal(validateNonEmpty(atLimit, 'symptomSignature', 500), atLimit);
  });

  test('error message names the offending field', () => {
    assert.throws(() => validateNonEmpty('', 'rootCause', 1000), /rootCause/);
  });
});

describe('splitSteps', () => {
  test('splits lines, trims, drops empties, and dedupes preserving order', () => {
    // Duplicate steps (same text on two lines) collapse into one entry —
    // required by the rule-merge logic, which unions step lists.
    assert.deepEqual(splitSteps('a\n\n b \nc\na'), ['a', 'b', 'c']);
  });

  test('caps the result at 20 steps', () => {
    const thirty = Array.from({ length: 30 }, (_, i) => `step ${i + 1}`).join('\n');
    const steps = splitSteps(thirty);
    assert.equal(steps.length, 20);
    assert.equal(steps[19], 'step 20');
  });

  test('throws TypeError on non-string input', () => {
    assert.throws(() => splitSteps(null), TypeError);
  });
});

describe('sanitizeTags', () => {
  test('lowercases, dedupes, and drops empty entries', () => {
    assert.deepEqual(sanitizeTags('API, api,,  Database'), ['api', 'database']);
  });

  test('returns an empty array for missing input', () => {
    assert.deepEqual(sanitizeTags(undefined), []);
    assert.deepEqual(sanitizeTags(null), []);
  });

  test('caps the result at 10 tags', () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `tag${i + 1}`).join(',');
    assert.equal(sanitizeTags(eleven).length, 10);
  });

  test('throws TypeError on non-string non-nullish input', () => {
    assert.throws(() => sanitizeTags(123), TypeError);
  });
});

describe('validateOptionalQuery', () => {
  test('trims valid values', () => {
    assert.equal(validateOptionalQuery('  db  ', 'query'), 'db');
  });

  test('maps missing and empty input to undefined', () => {
    assert.equal(validateOptionalQuery(undefined, 'query'), undefined);
    assert.equal(validateOptionalQuery('', 'query'), undefined);
    assert.equal(validateOptionalQuery('   ', 'query'), undefined);
  });

  test('rejects values over 200 characters', () => {
    const tooLong = 'a'.repeat(201);
    assert.throws(() => validateOptionalQuery(tooLong, 'query'), TypeError);
  });
});
