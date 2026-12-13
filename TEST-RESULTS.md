# OnceFixed — test results (2026-12-14)

Environment: Node v24.22.1, headless Chromium (Playwright), mock context
mode for the demo tests. Henry registered for ContextCon on HackerEarth
on 2026-12-14 and connected a Meko API key through the Secure Vault
(`custom.meko`, hosts `api.mekodata.ai` + `mcp.mekodata.ai`, bearer).
Later on 2026-12-14, in an approved foreground session, MCP
`initialize` + `tools/list` were run against the live Meko server
(https://mcp.mekodata.ai/mcp): **49 tools** returned, full schemas saved
at `../../verification/meko-tools-list-2026-12-14.json`. No `tools/call`
has been made — live calls are reserved for demo/judging to protect the
500-turn non-renewing free tier. Everything below marked "observed" was
directly seen in test output or screenshots; live Meko-mode behaviour
beyond the schema check is still code-derived.

## Unit / integration — 11/11 pass (observed)

`node --test tests/oncefixed.test.mjs`

- Seed shape: 16 tickets, 8 shared memories, 10 repeats + 6 novel.
- Triage calibration: every repeat's top memory is its true cluster and
  classifies **known** (scores 0.25–0.61); novel tickets never classify
  known (≤ 0.22) — no wrong-fix reuse.
- Known ticket #2041 reuses the Dec 3 fix, cites ticket #1042, reuse
  counter increments.
- Live learning: #2051 novel → promoted to shared → #2052 recognised as
  known (0.24) and answered citing #2051.
- Reviewer flags the $4,800 refund (#2054) for human approval; blocks
  credential-asking and uncited drafts.
- Token accounting: memory beats baseline on all 16 tickets; full run =
  11/16 recognised (69%), avg 320 vs 1,027 tokens, 11,314 saved (69%),
  5 promotions.
- Write-back: conversation (2 turns), artifact `fix-2047.md`, trace with
  Triage → Resolver → Reviewer; why-summary generated from trace.
- Reset restores exact seed state. Search deterministic, matched terms
  returned. Token estimate chars/4.

## Browser E2E — 22/22 pass (observed, screenshots in `screenshots/`)

`tests/e2e.mjs` — served the static app, clicked through every page and
function in headless Chromium:

- Inbox lists 16 tickets; mock-mode badge visible; search filter works.
- Ticket detail → run agents → draft with citation, 3-agent trace, why
  summary, token line (02-ticket-known.png).
- #2051 novel + promoted; #2052 "Seen before" pill after learning.
- #2054 refund shows "needs human approval".
- Memory explorer: shared memories + artifacts listed (03-memory.png).
- Run full demo → dashboard: 69% repeat rate, token bars, SQL panel,
  16-row per-ticket table (04-dashboard.png — numbers read off screen:
  69%, 69%, $0.01, 5 promoted, 320 vs 1,027).
- Settings page explains mock vs Meko (05-settings.png).
- State persists across reload (localStorage); Reset returns tickets to
  open. Zero page errors.

## Bugs found and fixed during testing

1. Reviewer false-positive: draft containing "shared memory" tripped the
   credential-request rule via the substring "share". Fixed with word
   boundaries + "your password" phrasing.
2. Order sensitivity: resolving other tickets first diluted IDF and
   dropped repeat #2042 to "similar" (0.226). Seed symptom text enriched
   with customer wording ("bill"); #2042 now known in both orders,
   dashboard stable at 69%.
3. Favicon 404 in E2E console — inline SVG favicon added.

## Live Meko schema verification (2026-12-14, observed)

`initialize` + `tools/list` against https://mcp.mekodata.ai/mcp returned
49 tools. `js/context.mjs` and `scripts/seed-meko.mjs` were compared
argument-by-argument against the live schemas (every schema is
`additionalProperties: false`). Mismatches found and fixed:

1. **`context_search`** requires `query` + `conversation_id` — the code
   sent no conversation. Now one conversation is created per ticket
   (`conversation_create`, agent_id `oncefixed`, session dedup key)
   before any search or write, and its UUID nests every later call.
2. **`memory_add`** takes `text` (not `content`), requires
   `conversation_id`, and `metadata` is a JSON string (not an object).
   Fixed; the returned memory UUID is captured for promotion.
3. **Promotion** has a dedicated tool: `memory_promote` exists
   (required `conversation_id`, `memory_ids` = UUIDs from
   `memory_add`). The adapter previously re-added the memory with a
   shared scope; it now calls `memory_promote`, and errors honestly if
   no Meko UUID is known for a local memory.
4. **`conversation_add_message`** requires `conversation_id`, `input`,
   `output` (one prompt/response pair per turn; `reasoning` and `plan`
   optional). The code invented a string conversation id and sent
   `role`/`content`. Now the customer message and Resolver draft are
   paired into one turn under the real conversation UUID, with
   reasoning and plan attached.
5. **`artifact_put`** requires `filename`, `content_base64`,
   `content_type`, `conversation_id` (was `name`/`content`). Fixed,
   UTF-8-safe base64.
6. **`datapack_id` is a UUID**, not a name, and was being injected into
   every call. A name from Settings is now resolved in `init()` via
   `datapack_search` (exact name), falling back to `datapack_create`;
   each tool receives only its documented arguments.
7. **`knowledgebase_upload_document`** (seed script) requires
   `filename`, `size`, `content_hash` (SHA-256 hex), `conversation_id`,
   `content_head_base64` (first 3072 bytes) and returns a presigned S3
   URL — the bytes are then POSTed as multipart form data (fields in
   order, file last), with `already_uploaded` deduplication. The seed
   script previously sent `title`/`content`. It now also creates one
   seed conversation first and promotes each December fix with
   `memory_promote` so it lands in shared memory.
8. **User-Agent**: Meko rejects requests without one. Already sent
   (`oncefixed/1.0`); noted that browsers override it with their own,
   which also satisfies the requirement.
9. `notifications/initialized` is now sent after `initialize`, and
   per-resolution token spend is recorded with `track_token_usage`
   (required `conversation_id`, `name`) in Meko mode; mock mode no-ops.

Verification without live calls (observed): a stubbed-`fetch` run of
the full pipeline (ticket #2051) and of `scripts/seed-meko.mjs`
produced 8 and 24 tool calls respectively; every call's arguments were
checked programmatically against the saved live schemas — required
fields present, no undocumented fields, User-Agent on every request,
datapack name resolved to the UUID, S3 multipart field order correct
(7 uploads). Unit tests re-run after the fixes: **11/11 pass**. Browser
E2E re-run: **22/22 pass**, zero page errors. Headline numbers
unchanged: 11/16 recognised (69%), avg 320 vs 1,027 tokens, 11,314
saved (69%), 5 promotions.

## Not yet verified

- Any live `tools/call`: response shapes (where IDs appear in results)
  are parsed defensively but unconfirmed; `datapack_search` /
  `datapack_create` behaviour, conversation creation, memory
  add/promote, artifact upload, token tracking and the S3 knowledge
  upload have only been exercised against stubs. Deliberately deferred
  to demo/judging to protect the 500-turn free tier.
- Which datapack the connected key targets / whether
  `oncefixed-support` already exists on the account (resolved at
  connect time by the code above).
- `scripts/seed-meko.mjs` against a live datapack.
- Live demo deployment: **done 2026-12-14** — production
  https://oncefixed.amplify.app (deployment `hbfe3ge3hs`), preview
  https://preview-ovwy--oncefixed.amplify.app (`oynw2ch8rz`), curl-verified
  HTTP 200 on all assets, served index.html byte-identical; see
  `../deploy/DEPLOY.md`. Public GitHub repo
  (https://github.com/jooyounghun/oncefixed) still pending creation —
  needs a live browser session; local repo committed and secret-scanned.
- Demo video recording/upload (script ready; channel confirm with Henry).
