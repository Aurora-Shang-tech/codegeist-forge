/**
 * ContextHeal — pure input validation helpers.
 *
 * Rovo action payloads come straight from an LLM, so every field is treated
 * as untrusted: trimmed, length-capped, and type-checked before anything is
 * persisted or sent to a product REST API. These helpers throw TypeError
 * with a message that names the offending field, so the agent can read the
 * failure and correct its own tool call.
 */

/** Jira issue keys look like "ABC-123" (uppercase project key, then number). */
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9]*-\d+$/;

/**
 * Validate and normalize a Jira issue key: trims whitespace and uppercases
 * the input ("ssp-101" → "SSP-101"). Throws TypeError when the value does
 * not look like an issue key.
 */
export function validateIssueKey(value) {
  if (typeof value !== 'string') {
    throw new TypeError('issueKey must be a string, for example "ABC-123"');
  }
  const normalized = value.trim().toUpperCase();
  if (!ISSUE_KEY_PATTERN.test(normalized)) {
    throw new TypeError(`issueKey "${value}" must look like "ABC-123"`);
  }
  return normalized;
}

/**
 * Require a non-empty string of at most `maxLength` characters and return it
 * trimmed. `name` is used in the error message.
 */
export function validateNonEmpty(value, name, maxLength) {
  if (typeof value !== 'string') {
    throw new TypeError(`${name} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  if (trimmed.length > maxLength) {
    throw new TypeError(
      `${name} must be a non-empty string of at most ${maxLength} characters`,
    );
  }
  return trimmed;
}

/**
 * Parse a multi-line string into a list of remediation steps: one step per
 * line, trimmed, empty lines dropped, duplicates removed (first occurrence
 * wins), capped at 20 steps.
 */
export function splitSteps(raw) {
  if (typeof raw !== 'string') {
    throw new TypeError(
      'remediationSteps must be a string with one step per line',
    );
  }
  const steps = [];
  for (const line of raw.split(/\r?\n/)) {
    const step = line.trim();
    if (step.length > 0 && !steps.includes(step)) {
      steps.push(step);
    }
    if (steps.length >= 20) {
      break;
    }
  }
  return steps;
}

/**
 * Parse a comma-separated tag string into a normalized tag list:
 * lowercased, trimmed, empty entries dropped, deduplicated, capped at 10.
 * Missing/nullish input is treated as "no tags" rather than an error.
 */
export function sanitizeTags(raw) {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (typeof raw !== 'string') {
    throw new TypeError('tags must be a comma-separated string');
  }
  const tags = [];
  for (const part of raw.split(',')) {
    const tag = part.trim().toLowerCase();
    if (tag.length > 0 && !tags.includes(tag)) {
      tags.push(tag);
    }
    if (tags.length >= 10) {
      break;
    }
  }
  return tags;
}

/**
 * Validate an optional free-text query (keyword search): returns undefined
 * for missing/blank input, otherwise the trimmed value capped at 200
 * characters.
 */
export function validateOptionalQuery(value, name) {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new TypeError(`${name} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.length > 200) {
    throw new TypeError(`${name} must be at most 200 characters`);
  }
  return trimmed;
}
