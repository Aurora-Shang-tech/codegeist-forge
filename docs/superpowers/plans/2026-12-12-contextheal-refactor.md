# ContextHeal Refactor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refactor the hello-world Rovo agent into "ContextHeal" — a Rovo agent that diagnoses Jira issues from live context + a self-evolving fix-rule memory persisted in Forge KVS, with 3 Rovo actions, full unit tests, and a clean `forge lint`.

**Architecture:** Testable core modules with dependency injection (pure matching engine → KVS-backed memory store → thin Jira/Confluence REST clients → orchestrator), wired to real `@forge/api`/`@forge/kvs` only in the `src/index.js` adapter. Tests use `node:test` with hand-rolled in-memory mocks; no test-framework dependencies.

**Tech Stack:** Atlassian Forge (nodejs24.x runtime), `@forge/api` (asUser REST), `@forge/kvs` (named `kvs` export), Node ESM, `node:test`.

**Spec:** User message of 2026-12-12 (this conversation) + `../CLAUDE.md` Project 1 rules + `AGENTS.md` Forge conventions.

## Global Constraints

- `app.id` MUST stay exactly `ari:cloud:ecosystem::app/b1e57c42-eef5-43f5-83b2-492921bad3d7`; the `app.runtime` block (nodejs24.x / 256MB / arm64) MUST stay unchanged.
- Preserve Forge CLI 16.x `rovo:agent` module schema conventions: agent `key/name/description/prompt/conversationStarters/actions`; action `key/name/function/actionVerb/description/inputs`; function `key/handler` as `index.<fnName>`.
- Product REST calls use `api.asUser()` (AGENTS.md security rule).
- Minimal scopes: `read:jira-work`, `read:confluence-content.all`, `storage:app`. No Jira/Confluence write scopes — no action writes to the products (the retrospective markdown is *returned*, not posted); AGENTS.md mandates minimum scopes. Flag to user in final report.
- All user-facing copy (prompt, descriptions, starters, markdown) in English.
- No secrets in code; ship `.env.example`. `.gitignore` excludes `.env`.
- Tests: `node:test` + `node:assert/strict` only; `package.json` gets `"type": "module"`; script `"test": "node --test tests/"`.
- This directory is NOT a git repo and the user has not asked for one → no commit steps anywhere in this plan.
- All commands run inside WSL (project lives on ext4; Windows npm on `\\wsl$` is unreliable). Wrapper: `wsl.exe -d Ubuntu -e bash -lc 'cd /home/sxw/hackathons-2026/01-codegeist-forge && <CMD>'`. Referred to below as `RUN <CMD>`.

## Review Focus

1. CJK/unicode symptom text must tokenize into usable terms (not be stripped to nothing) — pinned by unicode assertions in `tests/scoring.test.js`.
2. Lowercase issue keys (`ssp-101`) must be accepted and normalized to `SSP-101` — pinned in `tests/validation.test.js`.
3. KVS index drift (index references a deleted rule item) must self-heal by compaction, never crash — pinned in `tests/memory.test.js`.
4. Partial product outage (e.g. Confluence 500) must degrade gracefully (`degraded[]` entry, empty section) — pinned in `tests/context-builder.test.js`.
5. Upstream auth failure (Jira 401) must surface a typed error (`status`, `source`) — pinned in `tests/jira.test.js` / `tests/confluence.test.js`.
6. Oversized inputs (501-char signature, 30 steps) must be capped/rejected before persistence — pinned in `tests/validation.test.js`.

---

### Task 1: Scaffold, dependencies, repo hygiene

**Files:**
- Modify: `package.json` (rewrite)
- Create: `.gitignore`, `.env.example`, `tests/` (empty dir)

**Interfaces:**
- Produces: npm packages `@forge/api`, `@forge/kvs` installed; `"type": "module"` so all later ESM tests run; `npm test` script used by every later task.

- [ ] **Step 1: Rewrite `package.json`** (no dependencies block — npm adds it in Step 2):

```json
{
  "name": "contextheal",
  "version": "2.0.0",
  "description": "ContextHeal — a Rovo agent with a self-evolving fix-rule memory (Codegeist 2026)",
  "main": "src/index.js",
  "type": "module",
  "private": true,
  "license": "MIT",
  "scripts": {
    "test": "node --test tests/",
    "lint": "forge lint"
  }
}
```

- [ ] **Step 2: Install dependencies** — RUN `npm install @forge/api@latest @forge/kvs@latest`. Expected: package.json gains a `dependencies` block with real latest versions; lockfile updated.
- [ ] **Step 3: Create `.gitignore`**: `node_modules/`, `.env`, `.env.*`, `!.env.example`, `.DS_Store`, `*.log`.
- [ ] **Step 4: Create `.env.example`** — comment-only file documenting that no external secrets are required (Atlassian auth + storage are platform-provided) and that `.env` must never be committed.
- [ ] **Step 5: Verify** — RUN `npm ls @forge/api @forge/kvs` (both listed, no errors) and `node --input-type=module -e "import('@forge/api').then(()=>import('@forge/kvs')).then(()=>console.log('deps import OK'))"` (prints `deps import OK`).

### Task 2: Pure matching engine `src/scoring.js`

**Files:**
- Create: `src/scoring.js`
- Test: `tests/scoring.test.js`

**Interfaces:**
- Produces (used by Tasks 4, 7): `normalizeText(text: string): string`; `tokenize(text: string): string[]`; `keyTerms(text: string, maxTerms?: number): string[]`; `jaccardSimilarity(tokensA: string[], tokensB: string[]): number`; `slugify(text: string, maxLength?: number): string`; `STOPWORDS: Set<string>`.

- [ ] **Step 1: Write failing tests** — `tests/scoring.test.js`, asserting:
  - `normalizeText('  DB **Connection** Failed!! ')` → `'db connection failed'`; `normalizeText('数据库 连接超时')` → `'数据库 连接超时'` (unicode preserved).
  - `tokenize('The DB connection failed; retry DB!')` → `['db','connection','failed','retry','db']` (stopwords + punctuation dropped, min length 2, duplicates kept); `tokenize('数据库 连接超时')` → `['数据库','连接超时']`; `tokenize(null)` throws TypeError.
  - `keyTerms('db db db timeout timeout disk', 2)` → `['db','timeout']` (frequency desc, stable by first occurrence); `keyTerms('the it is', 5)` → `[]`.
  - `jaccardSimilarity(['a','b'],['a','b'])` → `1`; `(['a'],['b'])` → `0`; `([],[])` → `0`; `(['a','b','c'],['a','b'])` → `2/3`.
  - `slugify('DB Connection Timeout!!!')` → `'db-connection-timeout'`; `slugify('  ')` → `''`; `slugify('a b c d e f', 7)` → `'a-b-c-d'` (truncated at maxLength without trailing dash).
- [ ] **Step 2: RUN `node --test tests/scoring.test.js`** — Expected: FAIL (module not found).
- [ ] **Step 3: Implement `src/scoring.js`** — `normalizeText`: lowercase, replace non `\p{L}\p{N}` with space (regex `/[^\p{L}\p{N}]+/gu`), collapse/trim. `tokenize`: normalize → split on spaces → drop tokens shorter than 2 or in `STOPWORDS`. `keyTerms`: count frequencies, sort by (count desc, first-occurrence asc), slice maxTerms (default 8). `jaccardSimilarity`: set union/intersection, 0 when both empty. `slugify`: tokenize → join `'-'` → slice to maxLength (default 48) → strip trailing `'-'`.
- [ ] **Step 4: RUN `node --test tests/scoring.test.js`** — Expected: PASS.
- [ ] **Step 5: RUN full suite `npm test`** — Expected: PASS (only this suite exists).

### Task 3: Input validation `src/validation.js`

**Files:**
- Create: `src/validation.js`
- Test: `tests/validation.test.js`

**Interfaces:**
- Produces (used by Task 8): `validateIssueKey(value: string): string`; `validateNonEmpty(value: string, name: string, maxLength: number): string`; `splitSteps(raw: string): string[]`; `sanitizeTags(raw: string): string[]`; `validateOptionalQuery(value: string, name: string): string | undefined`.

- [ ] **Step 1: Write failing tests** — `tests/validation.test.js`, asserting:
  - `validateIssueKey('ssp-101')` → `'SSP-101'` (trim + uppercase); `validateIssueKey('  ABC-7  ')` → `'ABC-7'`; `validateIssueKey('ABC 123')`, `validateIssueKey('ABC-')`, `validateIssueKey('')`, `validateIssueKey(42)` all throw TypeError. Pattern: `/^[A-Z][A-Z0-9]*-\d+$/` after normalization.
  - `validateNonEmpty('  x  ', 'symptomSignature', 500)` → `'x'`; `validateNonEmpty('   ', 'symptomSignature', 500)` throws; a 501-char string throws; a 500-char string passes.
  - `splitSteps('a\n\n b \nc\na')` → `['a','b','c','a']` (trim, drop empties, dedupe preserving order); 30 lines → capped at 20; `splitSteps(null)` throws TypeError.
  - `sanitizeTags('API, api,,  Database')` → `['api','database']` (lowercase, dedupe, drop empties); `sanitizeTags(undefined)` → `[]`; `sanitizeTags(123)` throws.
  - `validateOptionalQuery('  db  ', 'query')` → `'db'`; `validateOptionalQuery(undefined, 'query')` → `undefined`; `validateOptionalQuery('', 'query')` → `undefined`; 201-char throws (cap 200).
- [ ] **Step 2: RUN `node --test tests/validation.test.js`** — Expected: FAIL (module not found).
- [ ] **Step 3: Implement `src/validation.js`** per pinned semantics above.
- [ ] **Step 4: RUN `node --test tests/validation.test.js`** — Expected: PASS.
- [ ] **Step 5: RUN `npm test`** — Expected: PASS.

### Task 4: Self-evolving memory store `src/memory.js`

**Files:**
- Create: `src/memory.js`
- Test: `tests/memory.test.js`
- Test infra: `tests/mocks/kvs.js`

**Interfaces:**
- Consumes: `normalizeText`, `tokenize`, `keyTerms`, `jaccardSimilarity`, `slugify` from `src/scoring.js`.
- Produces (used by Tasks 7, 8): `createMemoryStore({ kvs, crypto, now })` → `{ upsertRule, getMatchingRules, listRules, getStats, buildRetrospectiveMarkdown }`.
  - `upsertRule({ symptomSignature, rootCause, remediationSteps, sourceIssueKey, tags })` → `Promise<{ rule, mergeMode: 'created'|'merged' }>`
  - `getMatchingRules(query: string, { limit = 5, recordHits = false } = {})` → `Promise<{ rules: Array<rule & { matchScore: number }>, total: number }>`
  - `listRules({ query, tag } = {})` → `Promise<{ rules: rule[], stats: { totalRules: number, totalHits: number } }>`
  - `getStats()` → `Promise<{ totalRules: number, totalHits: number }>`
  - `buildRetrospectiveMarkdown(rule): string` (pure)
- Rule shape (pinned): `{ id, symptomSignature, normalizedSignature, rootCause, remediationSteps: string[], tags: string[], sourceIssues: string[], hitCount: number, confirmations: number, confidence: number, createdAt: string, updatedAt: string, lastHitAt: string|null }`.
- KVS layout (pinned): index `'rules/index'` → `{ ids: string[] }`; items `'rules/item/<id>'`.
- id (pinned): `${slugify(normalized, 40) || 'rule'}-${sha256(normalized).slice(0,8)}`.

- [ ] **Step 1: Create `tests/mocks/kvs.js`** — `createMockKvs(initial = {})` returns `{ get, set, delete, _dump }` backed by a `Map`; `get`/`set` deep-copy via `structuredClone`; `set`/`get`/`delete` record calls in `_calls` arrays; a `failNextSet` flag on the mock makes the next `set` reject with `new Error('KVS write failed')` (for error-path tests).
- [ ] **Step 2: Write failing tests** — `tests/memory.test.js` uses real `node:crypto` and a fixed `now = () => '2026-12-12T00:00:00.000Z'`. Assert:
  1. First `upsertRule({ symptomSignature: 'DB Connection Timeout!!!', rootCause: 'pool exhaustion', remediationSteps: 'restart pool\nraise pool size', sourceIssueKey: 'SSP-1', tags: 'db, timeout' })` → `mergeMode 'created'`; rule has `confidence 0.5`, `confirmations 0`, `hitCount 0`, `lastHitAt null`, `tags ['db','timeout']`, `sourceIssues ['SSP-1']`, `normalizedSignature 'db connection timeout'`; index contains the id; item stored at `rules/item/<id>`.
  2. Re-upserting `'db connection timeout!!!'` (same after normalization) → `mergeMode 'merged'`; `confirmations 1`; `confidence 0.67`; `createdAt` unchanged; steps union `['restart pool','raise pool size']`; `sourceIssues` gains the new key.
  3. Third confirmation → `confidence 0.75` (formula `(confirmations+1)/(confirmations+2)` rounded 2dp).
  4. Index holds exactly one id after 3 same-signature upserts.
  5. `getMatchingRules('connection timeout', {})` ranks the timeout rule first with `matchScore > 0`; with a second unrelated rule stored, query `'connection timeout'` puts timeout rule first.
  6. Query matching nothing (e.g. `'quantum flux'`) → `{ rules: [], total: 2 }`.
  7. Empty query `''` → returns up to `limit` rules ordered `updatedAt` desc with `matchScore 0`.
  8. `getMatchingRules(query, { recordHits: true })` persists `hitCount + 1` and `lastHitAt` on returned rules only.
  9. `listRules({ tag: 'db' })` filters; `stats` counts ALL rules: `{ totalRules: 2, totalHits: <sum> }`. `listRules({ query: 'pool' })` substring-matches rootCause.
  10. Empty store: `listRules()` → `{ rules: [], stats: { totalRules: 0, totalHits: 0 } }`; `getMatchingRules('x')` → `{ rules: [], total: 0 }`.
  11. Index drift: pre-seed index with id `'ghost'` and no item → `listRules` skips it and rewrites the index without `'ghost'`.
  12. `failNextSet` → `upsertRule` rejects with `Error: KVS write failed`.
  13. `upsertRule({ symptomSignature: 'the it is', ... })` (stopword-only) throws TypeError; `upsertRule` without `sourceIssueKey` throws TypeError.
  14. `buildRetrospectiveMarkdown(rule)` contains `## Resolved: <signature>`, `**Root cause:** ...`, numbered steps `1. restart pool`, `**Tags:** db, timeout`, and no Tags line when `tags` empty.
- [ ] **Step 3: RUN `node --test tests/memory.test.js`** — Expected: FAIL.
- [ ] **Step 4: Implement `src/memory.js`** — semantics pinned:
  - Merge (duplicate id): `confirmations + 1`; recompute confidence; `rootCause` ← new value; steps/tags/sourceIssues = ordered union (existing first), caps 20/10/20; `updatedAt` ← now; `createdAt`/`hitCount`/`lastHitAt` kept.
  - `getMatchingRules` loads index → `Promise.all` gets → skips missing items AND compacts the index when drift found → scores `jaccard(tokenize(query), tokenize(signature + ' ' + tags.join(' ') + ' ' + rootCause))` → non-empty query: drop score-0 rules; empty query: all rules score 0 → sort score desc, confidence desc, hitCount desc, updatedAt desc → slice limit → `recordHits`: persist `hitCount+1`, `lastHitAt=now()` for returned rules.
  - `listRules` filter: tag → `rule.tags.includes(tag.toLowerCase())`; query → case-insensitive substring of symptomSignature, rootCause, or joined tags; sort updatedAt desc; stats over ALL rules.
  - Input validation in `upsertRule`: non-empty normalized signature, non-empty rootCause, ≥1 step, sourceIssueKey present — throw TypeError with the field name.
- [ ] **Step 5: RUN `node --test tests/memory.test.js`** — Expected: PASS.
- [ ] **Step 6: RUN `npm test`** — Expected: PASS.

### Task 5: Jira client `src/jira.js`

**Files:**
- Create: `src/jira.js`
- Test: `tests/jira.test.js`
- Test infra: `tests/mocks/forge-api.js`

**Interfaces:**
- Consumes: mock api factory (this task), `extractAdfText` (this task).
- Produces (used by Tasks 7, 8): `createJiraClient({ api })` → `{ fetchIssue(issueKey), fetchComments(issueKey, { maxResults = 20 }), searchResolvedIssues(keywords: string[], { excludeKey, maxResults = 10 }) }`; pure `extractAdfText(node): string`; pure `buildResolvedIssuesJql(keywords: string[]): string | null`.
- Mock api contract (pinned, reused by Task 6): `createMockApi(routes)` with route `{ product: 'jira'|'confluence', url: string|RegExp, response: { status?, json? } | async (method, url) => ({ status, json }) }` → returns `{ asUser: () => ({ requestJira, requestConfluence }), _calls: [{ product, method, url }] }`; unmatched URLs → `{ ok: false, status: 404 }`; response objects get `json: async () => structuredClone(json)` and `ok = status < 300`.

- [ ] **Step 1: Create `tests/mocks/forge-api.js`** per the pinned contract.
- [ ] **Step 2: Write failing tests** — `tests/jira.test.js`:
  - `extractAdfText({ type:'doc', content:[{ type:'paragraph', content:[{type:'text',text:'DB'},{type:'text',text:'down'}] },{ type:'bulletList', content:[{type:'listItem',content:[{type:'paragraph',content:[{type:'text',text:'pool'}]}]}] }] })` → `'DB down pool'`; `extractAdfText(undefined)` → `''`; `extractAdfText({ type:'paragraph', content:[{type:'hardBreak'}] })` → `''`.
  - `buildResolvedIssuesJql(['db timeout','pool "size"'])` → `'resolution is not EMPTY AND (text ~ "db timeout" OR text ~ "pool \\"size\\"") ORDER BY updated DESC'`; `buildResolvedIssuesJql([])` → `null`; >5 keywords → only first 5 in JQL.
  - `fetchIssue('SSP-1')` (mocked `{ key:'SSP-1', fields:{ summary:'DB down', description: <adf>, status:{name:'Open'}, issuetype:{name:'Bug'}, priority:{name:'High'}, labels:['db'], updated:'2026-12-01', resolution:null } }`) → mapped `{ key:'SSP-1', summary:'DB down', descriptionText:'DB down', status:'Open', issuetype:'Bug', priority:'High', resolution:null, labels:['db'], updated:'2026-12-01' }`; request URL contains `/rest/api/3/issue/SSP-1`.
  - `fetchComments('SSP-1')` maps `comments[]` → `{ author: author.displayName, created, bodyText: extractAdfText(body) }`; URL contains `/comment?maxResults=20`.
  - `searchResolvedIssues(['db','timeout'], { excludeKey:'SSP-1' })`: mocked `issues: [SSP-1, SSP-2]` → returns only SSP-2 as `{ key, summary, status, resolution }`; `_calls[0].url` startsWith `/rest/api/3/search/jql` and its decoded `jql` param contains `resolution is not EMPTY`; `searchResolvedIssues([], {})` makes NO request (`_calls.length === 0`) and returns `[]`.
  - 401 response → rejected error has `.status === 401` and `.source === 'jira'`; response whose `json()` rejects → still rejects with `.status` set.
- [ ] **Step 3: RUN `node --test tests/jira.test.js`** — Expected: FAIL.
- [ ] **Step 4: Implement `src/jira.js`** — `asUser().requestJira(route`…`)` with pinned URLs: issue `…/issue/${key}?fields=summary,description,status,issuetype,priority,labels,created,updated,resolution`; comments `…/issue/${key}/comment?maxResults=${n}&orderBy=-created`; search `…/search/jql?jql=${jql}&fields=key,summary,status,resolution&maxResults=${n}`. Non-ok → throw `Object.assign(new Error(\`Jira API ${status} for ${label}\`), { status, source: 'jira' })` appending first `errorMessages` entry when present; guard `res.json()` failures.
- [ ] **Step 5: RUN `node --test tests/jira.test.js`** — Expected: PASS.
- [ ] **Step 6: RUN `npm test`** — Expected: PASS.

### Task 6: Confluence client `src/confluence.js`

**Files:**
- Create: `src/confluence.js`
- Test: `tests/confluence.test.js`

**Interfaces:**
- Consumes: `createMockApi` from Task 5.
- Produces (used by Tasks 7, 8): `createConfluenceClient({ api })` → `{ searchContent(keywords: string[], { maxResults = 10 } = {}) }`; pure `buildPageCql(keywords: string[]): string | null`.

- [ ] **Step 1: Write failing tests** — `tests/confluence.test.js`:
  - `buildPageCql(['db timeout','pool'])` → `'type=page AND (text ~ "db timeout" OR text ~ "pool") ORDER BY lastmodified desc'`; `buildPageCql([])` → `null`; `"` inside a keyword is escaped (`\\"`); >5 keywords capped at 5.
  - `searchContent(['db'])` with mocked results `[{ content:{id:'111',title:'Runbook',type:'page'}, excerpt:'how to fix' }, { content:{id:'222',title:'No excerpt'} }]` → `[{ id:'111', title:'Runbook', excerpt:'how to fix' }, { id:'222', title:'No excerpt', excerpt:'' }]`; URL startsWith `/wiki/rest/api/search`.
  - `searchContent([], {})` → `[]` with NO request.
  - 500 response → error with `.status === 500`, `.source === 'confluence'`.
- [ ] **Step 2: RUN `node --test tests/confluence.test.js`** — Expected: FAIL.
- [ ] **Step 3: Implement `src/confluence.js`** — GET `/wiki/rest/api/search?cql=${cql}&limit=${n}`; map `results[]` → `{ id: content.id, title: content.title, excerpt: excerpt ?? '' }`; same typed-error pattern as Jira with `source: 'confluence'`.
- [ ] **Step 4: RUN `node --test tests/confluence.test.js`** — Expected: PASS.
- [ ] **Step 5: RUN `npm test`** — Expected: PASS.

### Task 7: Diagnostic orchestrator `src/context-builder.js`

**Files:**
- Create: `src/context-builder.js`
- Test: `tests/context-builder.test.js`

**Interfaces:**
- Consumes: `createJiraClient`/`createConfluenceClient` shapes (Tasks 5–6), memory store shape (Task 4), `keyTerms` (Task 2).
- Produces (used by Task 8): `createContextBuilder({ jira, confluence, memory, now })` → `{ buildDiagnosticContext(issueKey: string): Promise<context> }` where `context = { success: true, issue, comments, derivedKeywords: string[], relatedResolvedIssues, relatedConfluenceDocs, memoryRules: Array<{ id, symptomSignature, rootCause, remediationSteps, confidence, hitCount, sourceIssues, matchScore }>, degraded: Array<{ source, error }>, generatedAt }`.

- [ ] **Step 1: Write failing tests** — `tests/context-builder.test.js` uses plain-object fake clients + `createMockKvs`-backed real memory store:
  1. Happy path: `issue.descriptionText` + comments feed `keyTerms(text, 6)` → `derivedKeywords`; `memoryRules` shape/order preserved from memory result; `degraded: []`; `success: true`; `generatedAt` from injected `now`.
  2. `getMatchingRules` was called with the derived keywords joined by spaces and `{ limit: 5, recordHits: true }` (assert on a recording fake).
  3. Confluence client rejects `'boom'` → `relatedConfluenceDocs: []` and `degraded: [{ source: 'confluence', error: 'boom' }]`, everything else populated, promise still resolves.
  4. Comments request rejects → `comments: []`, `degraded` contains `source 'jira:comments'`, keywords still derived from summary/description.
  5. `fetchIssue` rejects → `buildDiagnosticContext` rejects (propagates; the adapter turns it into `success:false`).
  6. Memory rejects → `memoryRules: []`, `degraded` contains `source 'memory'`.
- [ ] **Step 2: RUN `node --test tests/context-builder.test.js`** — Expected: FAIL.
- [ ] **Step 3: Implement `src/context-builder.js`** — flow pinned: `fetchIssue` awaited alone (failure propagates); then `Promise.allSettled([fetchComments, searchResolvedIssues(keywords, { excludeKey: issue.key }), searchContent(keywords), memory.getMatchingRules(keywords.join(' '), { limit: 5, recordHits: true })])`; keywords derived from `summary + ' ' + descriptionText + ' ' + comments' bodyText`; settled rejections mapped to `degraded` entries with sources `'jira:comments'`, `'jira:related-issues'`, `'confluence'`, `'memory'` and empty sections.
- [ ] **Step 4: RUN `node --test tests/context-builder.test.js`** — Expected: PASS.
- [ ] **Step 5: RUN `npm test`** — Expected: PASS.

### Task 8: Forge adapter `src/index.js` + smoke test

**Files:**
- Modify: `src/index.js` (full rewrite — `messageLogger` removed)
- Test: `tests/index.smoke.test.js`

**Interfaces:**
- Consumes: all factories (Tasks 4–7), validators (Task 3), `buildRetrospectiveMarkdown` (Task 4).
- Produces: manifest handler names pinned for Task 9 — `index.analyzeIssueContext`, `index.recordResolutionRule`, `index.listMemoryRules`.

- [ ] **Step 1: Write failing smoke test** — `tests/index.smoke.test.js` imports the REAL `src/index.js` (real `@forge/api`/`@forge/kvs` modules import cleanly; no network/storage is touched in these paths):
  - Exports `analyzeIssueContext`, `recordResolutionRule`, `listMemoryRules` are functions.
  - `await analyzeIssueContext({ issueKey: 'bad key' })` → `{ success: false, error: { message, type: 'TypeError' } }`.
  - `await recordResolutionRule({ symptomSignature: 'x', rootCause: 'y', remediationSteps: '', sourceIssueKey: 'SSP-1' })` → `{ success: false }` (empty steps rejected before storage).
  - `await analyzeIssueContext({})` → `{ success: false }`.
- [ ] **Step 2: RUN `node --test tests/index.smoke.test.js`** — Expected: FAIL (current index.js exports none of these).
- [ ] **Step 3: Implement `src/index.js`** — imports `api` from `@forge/api`, `{ kvs }` from `@forge/kvs`, `crypto` from `node:crypto`; composes real clients/store/builder once at module scope; three thin handlers, each `try { validate → delegate } catch (e) { return { success: false, error: { message: e.message, type: e.name } } }`:
  - `analyzeIssueContext(payload)`: `validateIssueKey(payload?.issueKey)` → `builder.buildDiagnosticContext(key)`.
  - `recordResolutionRule(payload)`: validate `symptomSignature` (≤500), `rootCause` (≤1000), `remediationSteps = splitSteps(...)` requiring ≥1 step (TypeError `'remediationSteps must contain at least one step'`), `sourceIssueKey`, `tags = sanitizeTags(...)` → `memory.upsertRule` → `{ success: true, mergeMode, rule, retrospectiveMarkdown: buildRetrospectiveMarkdown(rule) }`.
  - `listMemoryRules(payload)`: `memory.listRules({ query: validateOptionalQuery(payload?.query, 'query'), tag: validateOptionalQuery(payload?.tag, 'tag')?.toLowerCase() })` → `{ success: true, ...result }`.
- [ ] **Step 4: RUN `node --test tests/index.smoke.test.js`** — Expected: PASS.
- [ ] **Step 5: RUN `npm test`** — Expected: PASS (all suites).

### Task 9: Manifest rewrite + full verification

**Files:**
- Modify: `manifest.yml`

**Interfaces:**
- Consumes: handler names from Task 8.

- [ ] **Step 1: Rewrite `manifest.yml`** — exact content (app.id + runtime block byte-identical to current):
  - Agent: `key: contextheal-agent`, `name: ContextHeal`, English description + prompt mandating the sequence: (1) gather context via `analyze-issue-context` before diagnosing, (2) apply matching memory rules citing sources, (3) investigate via related issues/Confluence when no rule matches, (4) never record a rule until the user confirms the issue is resolved, then call `record-resolution-rule`, (5) report the retrospective and use `list-memory-rules` when asked what the team knows. 3 conversation starters ("Diagnose a Jira issue with team fix memory", "What fix rules has the team accumulated?", "Record this incident's fix as a rule").
  - Actions (schema conventions preserved): `analyze-issue-context` (GET, input `issueKey` string required), `record-resolution-rule` (POST, inputs `symptomSignature`/`rootCause`/`remediationSteps` (one step per line)/`sourceIssueKey` required string + optional `tags` comma-separated), `list-memory-rules` (GET, optional `query`, `tag`).
  - Functions: `analyzeIssueContext → index.analyzeIssueContext`, `recordResolutionRule → index.recordResolutionRule`, `listMemoryRules → index.listMemoryRules`.
  - `permissions.scopes`: `read:jira-work`, `read:confluence-content.all`, `storage:app`.
  - `app:` block unchanged.
- [ ] **Step 2: RUN full suite `npm test`** — Expected: PASS (≈40 tests).
- [ ] **Step 3: RUN `npx --yes @forge/cli@latest lint`** — Expected: no errors. If lint demands additional scopes for the rovo modules, add the minimal set lint requires and note it for the report.
- [ ] **Step 4: RUN final `npm test`** — Expected: PASS.

---

## Out of scope (suggest as next steps)

- README.md, deployment (`forge deploy`/`install` — needs `forge login`), Confluence write scopes if the agent should post retrospectives itself, rule deletion/expiry, KVS query() pagination migration.
