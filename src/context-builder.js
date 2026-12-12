/**
 * ContextHeal — diagnostic context orchestrator.
 *
 * Given an issue key, assembles everything the Rovo agent needs to diagnose
 * the problem in ONE structured payload:
 *   - the issue itself + recent comments (Jira),
 *   - similar resolved issues (Jira search),
 *   - related documentation (Confluence search),
 *   - the team's stored fix rules, ranked by match (Forge KVS memory).
 *
 * Failure policy: the issue itself is essential — if it cannot be fetched the
 * whole action fails. Everything else is optional: a failing section becomes
 * an entry in `degraded[]` with an empty section, so a Confluence outage
 * never blocks a diagnosis.
 */

import { keyTerms } from './scoring.js';

const KEYWORD_COUNT = 6;
const MEMORY_MATCH_LIMIT = 5;

export function createContextBuilder({ jira, confluence, memory, now = () => new Date().toISOString() }) {
  if (!jira || typeof jira.fetchIssue !== 'function') {
    throw new TypeError('createContextBuilder requires a jira client');
  }
  if (!confluence || typeof confluence.searchContent !== 'function') {
    throw new TypeError('createContextBuilder requires a confluence client');
  }
  if (!memory || typeof memory.getMatchingRules !== 'function') {
    throw new TypeError('createContextBuilder requires a memory store');
  }

  /**
   * Fetch comments tolerantly: comments only ENRICH the context, so a failure
   * degrades to an empty list instead of failing the action.
   */
  async function fetchCommentsTolerantly(issueKey, degraded) {
    try {
      return await jira.fetchComments(issueKey);
    } catch (error) {
      degraded.push({ source: 'jira:comments', error: error.message });
      return [];
    }
  }

  /**
   * Run one optional lookup and map its rejection into a degraded entry.
   * Returns a fallback value on failure so the happy-path shape stays stable.
   */
  async function settle(source, fallback, lookup) {
    try {
      return await lookup();
    } catch (error) {
      return { degraded: { source, error: error.message }, fallback };
    }
  }

  async function buildDiagnosticContext(issueKey) {
    // 1. The issue itself is the one essential input — let failures throw.
    const issue = await jira.fetchIssue(issueKey);

    const degraded = [];
    const comments = await fetchCommentsTolerantly(issue.key, degraded);

    // 2. Derive search keywords from everything we know about the symptom.
    const symptomText = [
      issue.summary,
      issue.descriptionText,
      ...comments.map((comment) => comment.bodyText),
    ].join(' ');
    const keywords = keyTerms(symptomText, KEYWORD_COUNT);
    const keywordQuery = keywords.join(' ');

    // 3. Fire the three optional lookups concurrently.
    const [relatedResult, docsResult, memoryResult] = await Promise.all([
      settle('jira:related-issues', [], () =>
        jira.searchResolvedIssues(keywords, { excludeKey: issue.key }),
      ),
      settle('confluence', [], () => confluence.searchContent(keywords)),
      settle('memory', [], () =>
        memory.getMatchingRules(keywordQuery, {
          limit: MEMORY_MATCH_LIMIT,
          recordHits: true,
        }),
      ),
    ]);

    for (const result of [relatedResult, docsResult, memoryResult]) {
      if (result && result.degraded) {
        degraded.push(result.degraded);
      }
    }

    // 4. Assemble the structured payload for the agent.
    return {
      success: true,
      issue,
      comments,
      derivedKeywords: keywords,
      relatedResolvedIssues: relatedResult.degraded ? [] : relatedResult,
      relatedConfluenceDocs: docsResult.degraded ? [] : docsResult,
      memoryRules: (memoryResult.degraded ? [] : memoryResult.rules ?? []).map((match) => ({
        id: match.id,
        symptomSignature: match.symptomSignature,
        rootCause: match.rootCause,
        remediationSteps: match.remediationSteps,
        confidence: match.confidence,
        hitCount: match.hitCount,
        sourceIssues: match.sourceIssues,
        matchScore: match.matchScore,
      })),
      degraded,
      generatedAt: now(),
    };
  }

  return { buildDiagnosticContext };
}
