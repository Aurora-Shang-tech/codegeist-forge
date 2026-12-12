/**
 * ContextHeal — Jira issue panel frontend (UI Kit, render: native).
 *
 * Shows, inside every Jira issue:
 *   1. Team Memory Status — library stats (total rules, total hits).
 *   2. Matched Resolution Rules — rules ranked for THIS issue by the same
 *      scoring pipeline the Rovo agent uses (via the shared context builder).
 *   3. Quick Record Fix Rule — persist the confirmed fix as team memory, with
 *      the Confluence-ready retrospective markdown.
 *
 * UI Kit native runtime notes (keep these rules when editing):
 *   - The entry point MUST be `ForgeReconciler.render(<App />)` (default
 *     export of @forge/react). There is no DOM here: never touch window,
 *     document, or navigator.
 *   - Issue context comes from `useProductContext()`, which is UNDEFINED on
 *     the first render frames — the invoke() below only runs once
 *     `context?.extension?.issue?.key` becomes available.
 *   - Every invoke() is wrapped in try/catch/finally so the panel can never
 *     spin forever: failures render their details inline, and finally always
 *     clears the loading state.
 *
 * Only components from @forge/react are used. This file runs ONLY inside the
 * Atlassian iframe — it is not unit-tested (a syntax check runs in CI/locally
 * via esbuild).
 */

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Text,
  Heading,
  Button,
  LoadingButton,
  TextArea,
  Textfield,
  Tag,
  SectionMessage,
  Spinner,
  Stack,
  Inline,
  Box,
  Lozenge,
  CodeBlock,
  EmptyState,
  Label,
  HelperMessage,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const percent = (value) => `${Math.round((value ?? 0) * 100)}%`;
const plural = (count, singular) => `${count} ${singular}${count === 1 ? '' : 's'}`;
const LOAD_WATCHDOG_MS = 15000;

/**
 * Same Laplace formula as the memory store: (confirmations+1)/(confirmations+2).
 * `c` counts how many times the SAME symptom signature was re-confirmed from
 * another issue (a freshly recorded rule has c = 0 → 50%). Stating the count
 * next to the fraction keeps the number honest for reviewers.
 */
function ConfidenceLine({ rule }) {
  const confirmations = rule.confirmations ?? 0;
  return (
    <Text size="small">
      Confidence {percent(rule.confidence)} — confirmed {confirmations}
      {confirmations === 1 ? ' time' : ' times'} · (c+1)/(c+2) = {confirmations + 1}/
      {confirmations + 2}
    </Text>
  );
}

function RuleCard({ rule }) {
  return (
    <Box padding="medium">
      <Stack space="space.100">
        <Text weight="semibold">{rule.symptomSignature}</Text>
        <Inline space="space.100" wrapSpacing>
          <Lozenge appearance="new">Match {percent(rule.matchScore)}</Lozenge>
          <Lozenge appearance={rule.confidence >= 0.7 ? 'success' : 'default'}>
            Confidence {percent(rule.confidence)}
          </Lozenge>
          <Lozenge>Hits {rule.hitCount}</Lozenge>
        </Inline>
        <ConfidenceLine rule={rule} />
        <Text size="small">Root cause: {rule.rootCause}</Text>
        <Stack space="space.050">
          {(rule.remediationSteps ?? []).map((step, index) => (
            <Text key={`${rule.id}-${index}`} size="small">
              {index + 1}. {step}
            </Text>
          ))}
        </Stack>
        {(rule.sourceIssues ?? []).length > 0 && (
          <Text size="small">Source issues: {rule.sourceIssues.join(', ')}</Text>
        )}
        {(rule.tags ?? []).length > 0 && (
          <Inline space="space.050">
            <Text size="small">Tags:</Text>
            {rule.tags.map((tag) => (
              <Tag key={tag} text={tag} />
            ))}
          </Inline>
        )}
      </Stack>
    </Box>
  );
}

const EMPTY_FORM = { rootCause: '', remediationSteps: '', tags: '' };

const App = () => {
  // useProductContext() is undefined on the first frames and fills in async.
  const context = useProductContext();
  const issueKey =
    context?.extension?.issue?.key ?? context?.platformContext?.issueKey ?? null;

  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [timedOut, setTimedOut] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [recording, setRecording] = useState(false);
  const [recordResult, setRecordResult] = useState(null);
  const [recordError, setRecordError] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [showMarkdown, setShowMarkdown] = useState(false);

  // Load panel data only once the issue key is known; every invoke() is
  // guarded by try/catch/finally so loading can never get stuck.
  useEffect(() => {
    if (!issueKey) {
      return undefined;
    }
    let cancelled = false;
    const watchdog = setTimeout(() => {
      if (!cancelled) {
        setTimedOut(true);
      }
    }, LOAD_WATCHDOG_MS);
    (async () => {
      try {
        const result = await invoke('getPanelData', { issueKey });
        if (cancelled) {
          return;
        }
        if (!result.success) {
          throw new Error(result.error?.message ?? 'Loading team memory failed.');
        }
        setData(result);
        setLoadError(null);
      } catch (error) {
        if (!cancelled) {
          setLoadError(error.message);
        }
      } finally {
        clearTimeout(watchdog);
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(watchdog);
    };
  }, [issueKey, reloadToken]);

  const handleRecord = async () => {
    setRecording(true);
    setRecordError(null);
    setRecordResult(null);
    setShowMarkdown(false);
    try {
      const result = await invoke('recordFixRule', { issueKey, ...form });
      if (!result.success) {
        throw new Error(result.error?.message ?? 'Recording the fix rule failed.');
      }
      setRecordResult(result);
      setForm(EMPTY_FORM);
      // Re-run the load effect so the matched-rules list and stats refresh.
      setReloadToken((token) => token + 1);
    } catch (error) {
      setRecordError(error.message);
    } finally {
      setRecording(false);
    }
  };

  // Context loaded but no issue key: the panel is not on an issue page.
  if (context !== undefined && context !== null && !issueKey) {
    return (
      <SectionMessage appearance="warning" title="Open this panel on a Jira issue">
        <Text>ContextHeal needs an issue context to match team memory.</Text>
      </SectionMessage>
    );
  }

  if (loading) {
    if (timedOut) {
      return (
        <SectionMessage appearance="error" title="Loading timed out">
          <Text>
            {loadError ?? 'The panel did not load in time. Try reopening the issue.'}
          </Text>
        </SectionMessage>
      );
    }
    return (
      <Inline space="space.100">
        <Spinner />
        <Text>Loading team memory…</Text>
      </Inline>
    );
  }

  if (loadError) {
    return (
      <SectionMessage appearance="error" title="ContextHeal panel failed to load">
        <Text>{loadError}</Text>
      </SectionMessage>
    );
  }

  if (!data) {
    return (
      <SectionMessage appearance="error" title="No data loaded">
        <Text>Panel data has not arrived yet — try reopening the issue.</Text>
      </SectionMessage>
    );
  }

  return (
    <Stack space="space.200">
      {/* No inner heading here on purpose: the panel title and description
          come from the jira:issuePanel manifest entry above the iframe. */}
      <Inline space="space.100">
        <Lozenge>{plural(data.stats.totalRules, 'rule')}</Lozenge>
        <Lozenge>{plural(data.stats.totalHits, 'hit')}</Lozenge>
      </Inline>

      {issueKey && data.summary ? (
        <Text size="small">
          Diagnosing {issueKey}: {data.summary}
        </Text>
      ) : null}

      {(data.degraded ?? []).length > 0 && (
        <SectionMessage appearance="warning" title="Some sources were degraded">
          <Stack space="space.050">
            {data.degraded.map((entry, index) => (
              <Text key={index} size="small">
                {entry.source}: {entry.error}
              </Text>
            ))}
          </Stack>
        </SectionMessage>
      )}

      <Stack space="space.100">
        <Heading size="xsmall">Matched Resolution Rules</Heading>
        {(data.rules ?? []).length === 0 ? (
          <EmptyState
            header="No matching fix rules yet"
            description="Once this issue is resolved, record the fix below — it becomes reusable team memory."
          />
        ) : (
          data.rules.map((rule) => <RuleCard key={rule.id} rule={rule} />)
        )}
      </Stack>

      <Stack space="space.100">
        <Heading size="xsmall">Quick Record Fix Rule</Heading>
        <HelperMessage>
          The symptom is derived from this issue automatically — just confirm the root cause and
          what actually fixed it.
        </HelperMessage>
        <Label labelFor="ch-root-cause">Root cause</Label>
        <TextArea
          id="ch-root-cause"
          name="rootCause"
          value={form.rootCause}
          onChange={(event) => setForm({ ...form, rootCause: event.target.value })}
          placeholder="The confirmed underlying cause"
        />
        <Label labelFor="ch-remediation-steps">Remediation steps</Label>
        <TextArea
          id="ch-remediation-steps"
          name="remediationSteps"
          value={form.remediationSteps}
          onChange={(event) => setForm({ ...form, remediationSteps: event.target.value })}
          placeholder="One step per line"
        />
        <Label labelFor="ch-tags">Tags</Label>
        <Textfield
          id="ch-tags"
          name="tags"
          value={form.tags}
          onChange={(event) => setForm({ ...form, tags: event.target.value })}
          placeholder="Comma-separated, e.g. api, timeout, database"
        />
        {recordError && (
          <SectionMessage appearance="error" title="Could not save the rule">
            <Text>{recordError}</Text>
          </SectionMessage>
        )}
        <Inline space="space.100">
          <LoadingButton appearance="primary" isLoading={recording} onClick={handleRecord}>
            Save to Team Memory
          </LoadingButton>
        </Inline>
        {recordResult && (
          <Stack space="space.100">
            <SectionMessage
              appearance="confirmation"
              title={`Fix rule saved (${recordResult.mergeMode})`}
            >
              <Text>The rule is now part of team memory and will surface in future diagnoses.</Text>
            </SectionMessage>
            <Inline space="space.100">
              <Button onClick={() => setShowMarkdown(!showMarkdown)}>
                {showMarkdown ? 'Hide retrospective' : 'Show retrospective markdown'}
              </Button>
            </Inline>
            {showMarkdown && <CodeBlock text={recordResult.retrospectiveMarkdown} />}
            {showMarkdown && (
              <HelperMessage>Select the markdown above and copy it into Confluence.</HelperMessage>
            )}
          </Stack>
        )}
      </Stack>
    </Stack>
  );
};

ForgeReconciler.render(<App />);
