/**
 * ContextHeal — Forge adapter (entry point).
 *
 * This module is the ONLY place where the real Atlassian Forge clients
 * (@forge/api, @forge/kvs) are wired into the testable core modules:
 *
 *   src/scoring.js          pure keyword/matching engine
 *   src/validation.js       pure input validation
 *   src/memory.js           self-evolving fix-rule memory (KVS-backed)
 *   src/jira.js             Jira REST client (asUser)
 *   src/confluence.js       Confluence search client (asUser)
 *   src/context-builder.js  diagnostic context orchestrator
 *
 * The exported handler names match the `function` entries in manifest.yml and
 * are invoked by the three Rovo actions:
 *   - analyze-issue-context  → index.analyzeIssueContext
 *   - record-resolution-rule → index.recordResolutionRule
 *   - list-memory-rules      → index.listMemoryRules
 * and by the Jira issue panel resolver:
 *   - jira:issuePanel        → index.issuePanelHandler
 *
 * Rovo actions communicate with the agent through their JSON return value, so
 * handlers NEVER throw: any failure is returned as
 * `{ success: false, error: { message, type } }`, which the agent can read
 * and relay to the user.
 */

import api from '@forge/api';
import { kvs } from '@forge/kvs';
import ResolverModule from '@forge/resolver';
// @forge/resolver ships as CommonJS: under Node ESM the class arrives on
// `.default` of the wrapped module. Handle both shapes for robustness.
const Resolver = ResolverModule.default ?? ResolverModule;
import crypto from 'node:crypto';

import { createJiraClient } from './jira.js';
import { createConfluenceClient } from './confluence.js';
import { createMemoryStore } from './memory.js';
import { createContextBuilder } from './context-builder.js';
import { createPanelHandlers } from './panel.js';
import {
  validateIssueKey,
  validateNonEmpty,
  splitSteps,
  sanitizeTags,
  validateOptionalQuery,
} from './validation.js';

// --- Composition root: real Forge dependencies, composed once per isolate ---

const jira = createJiraClient({ api });
const confluence = createConfluenceClient({ api });
const memory = createMemoryStore({ kvs, crypto });
const contextBuilder = createContextBuilder({ jira, confluence, memory });
const panelHandlers = createPanelHandlers({ jira, memory, contextBuilder });

/** Uniform structured-error wrapper for Rovo action handlers. */
function toActionError(error) {
  return {
    success: false,
    error: {
      message: error?.message ?? 'Unknown error',
      type: error?.name ?? 'Error',
    },
  };
}

/**
 * Action: analyze-issue-context (GET)
 * Gathers the issue, its comments, similar resolved issues, related
 * Confluence docs and the ranked fix-rule memory for one Jira issue.
 */
export async function analyzeIssueContext(payload) {
  try {
    const issueKey = validateIssueKey(payload?.issueKey);
    return await contextBuilder.buildDiagnosticContext(issueKey);
  } catch (error) {
    return toActionError(error);
  }
}

/**
 * Action: record-resolution-rule (POST)
 * Persists a CONFIRMED fix as a reusable rule (deduplicating/merging by
 * symptom signature) and returns a Confluence-ready retrospective summary.
 */
export async function recordResolutionRule(payload) {
  try {
    const symptomSignature = validateNonEmpty(payload?.symptomSignature, 'symptomSignature', 500);
    const rootCause = validateNonEmpty(payload?.rootCause, 'rootCause', 1000);
    const remediationSteps = splitSteps(payload?.remediationSteps);
    if (remediationSteps.length === 0) {
      throw new TypeError('remediationSteps must contain at least one step (one step per line)');
    }
    const sourceIssueKey = validateIssueKey(payload?.sourceIssueKey);
    const tags = sanitizeTags(payload?.tags);

    const { rule, mergeMode } = await memory.upsertRule({
      symptomSignature,
      rootCause,
      remediationSteps,
      sourceIssueKey,
      tags,
    });

    return {
      success: true,
      mergeMode,
      rule,
      retrospectiveMarkdown: memory.buildRetrospectiveMarkdown(rule),
    };
  } catch (error) {
    return toActionError(error);
  }
}

/**
 * Action: list-memory-rules (GET)
 * Searches the accumulated fix-rule library by keyword and/or tag and reports
 * library statistics (total rules, total hits).
 */
export async function listMemoryRules(payload) {
  try {
    const result = await memory.listRules({
      query: validateOptionalQuery(payload?.query, 'query'),
      tag: validateOptionalQuery(payload?.tag, 'tag')?.toLowerCase(),
    });
    return { success: true, ...result };
  } catch (error) {
    return toActionError(error);
  }
}

// --- Jira issue panel (UI Kit, render: native) -------------------------------
// The frontend (src/frontend/index.jsx) calls these two resolver endpoints
// via `invoke(name, payload)` from @forge/bridge.

const panelResolver = new Resolver();
panelResolver.define('getPanelData', ({ payload }) => panelHandlers.getPanelData(payload));
panelResolver.define('recordFixRule', ({ payload }) => panelHandlers.recordFixRule(payload));

/**
 * Resolver dispatcher for the jira:issuePanel module (manifest:
 * function key `issuePanelResolver`, handler `index.issuePanelHandler`).
 */
export const issuePanelHandler = panelResolver.getDefinitions();
