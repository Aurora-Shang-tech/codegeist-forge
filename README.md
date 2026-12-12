# ContextHeal

**Self-Evolving Incident Resolution Memory for Rovo & Jira** — a Codegeist 2026 entry built on Atlassian Forge.

ContextHeal turns every confirmed fix into reusable team memory. A **Rovo agent** diagnoses Jira issues by combining live context (issue details, comments, similar resolved issues, related Confluence pages) with an ever-growing library of fix rules persisted in **Forge KVS**. A **Jira issue panel** surfaces the same memory inline on every issue and lets engineers record a new rule in one click — so the next person who hits the same failure gets the proven fix first.

## Architecture

```mermaid
flowchart LR
    subgraph clients["Jira site"]
        panel["Jira Issue Panel<br/>(UI Kit, render: native)"]
        agent["Rovo Agent 'ContextHeal'<br/>(3 actions)"]
    end

    subgraph backend["Forge backend (nodejs24.x)"]
        resolver["Panel resolver<br/>(index.issuePanelHandler)"]
        actions["Rovo action handlers<br/>(analyze / record / list)"]
        builder["Context builder<br/>(orchestration + degradation)"]
        jira["Jira client<br/>(asUser REST v3)"]
        confluence["Confluence client<br/>(CQL search)"]
        memory["Memory store<br/>(dedupe, hybrid scoring)"]
    end

    kvs[("Forge KVS<br/>rules:index = id list<br/>rules:item = rule objects")]
    jiraApi[("Jira REST API")]
    confApi[("Confluence Search API")]

    panel -->|"invoke getPanelData / recordFixRule"| resolver
    agent --> actions
    resolver --> builder
    resolver --> memory
    actions --> builder
    actions --> memory
    builder --> jira
    builder --> confluence
    builder -->|"ranked matches"| memory
    memory --> kvs
    jira --> jiraApi
    confluence --> confApi
```

**Two-tier storage layout.** `rules:index` holds a lightweight list of rule ids; each full rule lives in its own `rules:item:<id>` value. This keeps every KVS value small, lets rules grow independently, and the index self-heals (dangling entries are compacted away on the next read). Rule ids are deterministic — `slug(normalized-signature)-sha256[:8]` — so recording the same symptom twice always merges into one rule: steps, tags and source issues are unioned, and hits are counted on retrieval.

## How recall works

1. **Tokenization** — lowercase, punctuation stripped, English stopwords removed, then a lightweight stemmer unifies plural and derivative forms (`exhausted` ≡ `exhaustion`, `connections` ≡ `connection`, `timeouts` ≡ `timeout`). CJK and other non-Latin text passes through untouched.
2. **Hybrid match score** — a short issue title is not diluted by a long rule:

   ```
   score = 0.65 × overlapCoefficient + 0.35 × jaccard
   overlapCoefficient = |A ∩ B| / min(|A|, |B|)
   ```

   A 5-word title fully contained in a 25-word rule still scores ≥ 0.65. Query tokens that hit a rule's tags add a bonus (+0.05 each, capped at +0.15); the final score is capped at 1.0. Rules below a match threshold are excluded.
3. **Confidence evolution** — every rule carries a Laplace-style confidence:

   ```
   confidence = (confirmations + 1) / (confirmations + 2)
   ```

   A freshly recorded rule starts at 50%; each re-confirmation of the same symptom from another issue pushes it toward 100% without ever reaching it. `hitCount` tracks how often a rule surfaced in diagnoses.

## What you get

- **Rovo agent "ContextHeal"** with a high-signal prompt: gather context first (`analyze-issue-context`), prefer proven fixes (citing source issues), confirm before writing (`record-resolution-rule`), and report library knowledge (`list-memory-rules`).
- **Jira issue panel** (UI Kit, `render: native`): team memory stats (rules / hits), matched resolution rules with match score, confidence formula and remediation steps, and a Quick Record form that returns a Confluence-ready retrospective markdown.
- **Graceful degradation**: the issue itself is essential, everything else (comments, Jira search, Confluence, memory) degrades to an explicit `degraded[]` entry instead of failing the panel or the agent.
- **Security posture**: all product calls run `asUser()` (users only ever see what they can see), all inputs are validated and length-capped, JQL/CQL values are escaped, and scopes are minimal (`read:jira-work`, `read:confluence-content.all`, `search:confluence`, `storage:app`).

## Project layout

```
src/
  index.js           Forge adapter: wires real @forge/api + @forge/kvs, exports handlers
  panel.js           Issue-panel backend handlers (reuses memory + context builder)
  memory.js          Self-evolving fix-rule memory on Forge KVS
  context-builder.js Diagnostic context orchestration with degraded[] sections
  jira.js            Jira REST client (issue, comments, resolved-issue search)
  confluence.js      Confluence search client
  scoring.js         Pure matching engine: tokenize/stem, overlap, jaccard, hybrid
  validation.js      Pure input validation (issue keys, caps, steps, tags)
  frontend/index.jsx Issue panel UI (UI Kit, ForgeReconciler + useProductContext)
tests/               node:test suites with in-memory KVS/API mocks (no framework deps)
```

## Local development

```bash
npm install
npm test              # unit tests via node:test (mock @forge/api + @forge/kvs)
npx @forge/cli@latest lint
```

The core modules take their dependencies through factories, so all business logic is tested against in-memory mocks with a frozen clock — the Forge clients are only wired in `src/index.js`.

## Deploy & install

Requires the Forge CLI (16.x) on Node.js ≥ 22.23.4.

```bash
forge login
forge deploy --non-interactive -e development
forge install --non-interactive --site <your-site>.atlassian.net --product jira --environment development
# after scope changes or to refresh modules on an installed site:
forge install --non-interactive --upgrade --site <your-site>.atlassian.net --product jira --environment development
```

Then open any Jira issue to see the **ContextHeal Team Memory** panel, or ask the Rovo agent to diagnose an issue.

## License

MIT
