/**
 * ContextHeal — Jira issue panel backend handlers.
 *
 * The issue panel (UI Kit, render: native) talks to these two handlers via
 * the module resolver. They REUSE the existing core modules — the diagnostic
 * orchestrator (context-builder), the memory store, the Jira client and the
 * shared validators — so the panel and the Rovo agent always see the same
 * business logic. Nothing here duplicates that logic.
 *
 * Failure policy mirrors the Rovo actions: handlers never throw. A failed
 * stats read or issue fetch degrades the corresponding section (the panel
 * still renders whatever it has); validation failures return structured
 * errors the form can display.
 */

import {
  validateIssueKey,
  validateNonEmpty,
  splitSteps,
  sanitizeTags,
} from './validation.js';

export function createPanelHandlers({ jira, memory, contextBuilder }) {
  if (!jira || typeof jira.fetchIssue !== 'function') {
    throw new TypeError('createPanelHandlers requires a jira client');
  }
  if (!memory || typeof memory.getStats !== 'function') {
    throw new TypeError('createPanelHandlers requires a memory store');
  }
  if (!contextBuilder || typeof contextBuilder.buildDiagnosticContext !== 'function') {
    throw new TypeError('createPanelHandlers requires a context builder');
  }

  function toActionError(error) {
    return {
      success: false,
      error: { message: error?.message ?? 'Unknown error', type: error?.name ?? 'Error' },
    };
  }

  /**
   * Everything the panel needs to render in one round trip: library stats,
   * the issue summary, matched fix rules (ranked by the same scoring the
   * Rovo agent uses), and any degraded sources.
   */
  async function getPanelData({ issueKey } = {}) {
    console.log('ContextHeal panel: getPanelData invoked', { issueKey });
    try {
      const key = validateIssueKey(issueKey);
      // Sequential on purpose: stats are read AFTER the context build so the
      // freshly recorded hit of this diagnosis is reflected in totalHits.
      const context = await contextBuilder.buildDiagnosticContext(key).catch((error) => ({
        error: error.message,
      }));
      const stats = await memory.getStats().catch((error) => ({ error: error.message }));

      const degraded = [];
      const issueContext = context.error ? null : context;
      if (context.error) {
        degraded.push({ source: 'issue', error: context.error });
      }
      if (stats.error) {
        degraded.push({ source: 'memory-stats', error: stats.error });
      }

      const result = {
        success: true,
        issueKey: key,
        summary: issueContext?.issue?.summary ?? null,
        stats: stats.error ? { totalRules: 0, totalHits: 0 } : stats,
        rules: issueContext?.memoryRules ?? [],
        degraded: [...(issueContext?.degraded ?? []), ...degraded],
      };
      console.log('ContextHeal panel: getPanelData succeeded', {
        issueKey: key,
        totalRules: result.stats.totalRules,
        matchedRules: result.rules.length,
        degraded: result.degraded.length,
      });
      return result;
    } catch (error) {
      console.error('ContextHeal panel: getPanelData failed', error);
      return toActionError(error);
    }
  }

  /**
   * Persist the fix the user just confirmed on this issue as a team rule.
   * The symptom signature is derived from the issue itself (title +
   * description), keeping the form to root cause / steps / tags.
   */
  async function recordFixRule({ issueKey, rootCause, remediationSteps, tags } = {}) {
    console.log('ContextHeal panel: recordFixRule invoked', { issueKey });
    try {
      const key = validateIssueKey(issueKey);
      const cause = validateNonEmpty(rootCause, 'rootCause', 1000);
      const steps = splitSteps(remediationSteps);
      if (steps.length === 0) {
        throw new TypeError('remediationSteps must contain at least one step (one step per line)');
      }
      const cleanTags = sanitizeTags(tags);

      const issue = await jira.fetchIssue(key);
      const signatureSource = [issue.summary, issue.descriptionText]
        .filter((part) => typeof part === 'string' && part.trim().length > 0)
        .join(' ')
        .trim();
      const symptomSignature = validateNonEmpty(
        signatureSource.slice(0, 500),
        'symptomSignature',
        500,
      );

      const { rule, mergeMode } = await memory.upsertRule({
        symptomSignature,
        rootCause: cause,
        remediationSteps: steps,
        sourceIssueKey: key,
        tags: cleanTags,
      });

      console.log('ContextHeal panel: recordFixRule succeeded', {
        issueKey: key,
        mergeMode,
        ruleId: rule.id,
      });
      return {
        success: true,
        mergeMode,
        rule,
        retrospectiveMarkdown: memory.buildRetrospectiveMarkdown(rule),
      };
    } catch (error) {
      console.error('ContextHeal panel: recordFixRule failed', error);
      return toActionError(error);
    }
  }

  return { getPanelData, recordFixRule };
}
