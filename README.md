# OnceFixed — fixed once, known by every agent

A support-desk copilot where three specialized agents — **Triage, Resolver,
Reviewer** — share one governed context in a **Meko datapack**, so no ticket
is ever solved twice.

Built for **ContextCon: Remember Everything** (Yugabyte / HackerEarth),
Theme 02 Agentic support — *"Never Solve It Twice"*, with Theme 07
auditability and Theme 08 token-efficiency evidence built in.

**Live demo:** https://oncefixed.amplify.app (mock mode by default — no
key needed; paste a Meko Cloud key in the *Meko connection* tab for the
real datapack). **Source:** https://github.com/jooyounghun/oncefixed

**Demo video:** https://youtu.be/LDVZNr_cLPE

## The problem

Support teams re-solve the same issues forever. The fix lives in one agent's
(or one human's) head, the next ticket arrives reworded, and the work — and
the LLM tokens — are spent again from zero. Worse, when an agent does answer,
nobody can say *why* it answered that way.

## How OnceFixed works

1. **Triage** searches shared memory *before* solving (`context_search` over
   memory + knowledge + conversations). It classifies the ticket
   **known / similar / novel** with a transparent score and the exact matched
   terms — the decision rule is shown in the UI, never a black box.
2. **Resolver** drafts the reply. Known issue → it reuses the proven fix and
   cites the original ticket. Novel issue → it drafts from runbook knowledge.
3. **Reviewer** checks the draft against support policy (refund thresholds,
   security escalation, citation required, never ask for credentials),
   approves or flags it for a human, and **promotes** new fixes from the
   Resolver's private memory into shared (collective) memory.

Every step writes back into the same datapack: the ticket conversation, the
decision trace (retrievals, scores, matched terms, decisions, flags, tokens),
a versioned fix artifact, and — for new learning — the memory itself. Any
human can open a ticket and answer *"why did the agent do that?"* in under
two minutes; the app generates that summary from the trace so it cannot drift
from what actually happened.

## Measured results (seeded demo, reproducible)

16 inbox tickets (10 reworded repeats of 8 known clusters, 6 novel), run
through the full pipeline from a clean reset:

| Metric | Result |
|---|---|
| Tickets recognised from shared memory | **11 / 16 (69%)** — 10 seeded repeats + 1 learned live |
| Avg context tokens per ticket, with memory | **320** |
| Avg context tokens per ticket, no-memory baseline | **1,027** |
| Context tokens saved | **11,314 (69%)** |
| New fixes promoted to shared memory | **5** |

Token counts are the actual context text each agent processed, estimated at
4 chars/token and labelled as such in the UI. The baseline is the same
tickets with memory disabled, where the Resolver must load the full runbook
corpus and re-derive every answer. At a blended $1.00 per 1M tokens the
batch saves about $0.01; the saving scales linearly with volume and model
price (≈707 tokens/ticket — at 10,000 tickets/month and $15/1M blended,
≈$106/month), but the larger win is consistency: every repeat gets the
*proven* fix, cited, instead of a fresh improvisation.

The live-learning proof is ticket pair **#2051 → #2052**: Face ID breaks after
a password change (novel, solved from the mobile runbook, promoted), then a
differently-worded fingerprint-unlock ticket is recognised instantly and
answered from the memory created minutes earlier.

## How Meko is used (all of it)

| Meko context part | OnceFixed use | MCP tool |
|---|---|---|
| Conversations | Every ticket thread: customer message + Resolver draft | `conversation_create`, `conversation_add_message` |
| Memory (private → shared) | New fixes saved privately, promoted to collective memory after Reviewer approval | `memory_add`, `memory_promote` |
| Knowledge | 6 runbooks + support policy, hybrid-searched for novel tickets | `knowledgebase_search`, `knowledgebase_upload_document` |
| Context search | Triage searches memory + knowledge + conversations in one call, before solving | `context_search` |
| Decision traces | Retrievals with scores, matched terms, decisions, flags, tokens — per ticket, nested under the ticket conversation; token spend recorded per resolution | conversation traces, `track_token_usage` |
| Artifacts | Versioned fix write-up per resolution (`fix-2041.md`, …) | `artifact_put` / `artifact_get` |
| Postgres in context | Impact metrics as SQL over resolution records (query shown on the dashboard) | AMP database |

## Mock mode vs Meko mode — honestly

The Meko free tier is 500 turns total and does not renew, so OnceFixed is
built behind a context adapter (`js/context.mjs`) with two implementations
of one interface:

- **Mock mode (default):** identical interface, local deterministic store.
  The full demo — triage, reuse, promotion, traces, dashboard — runs offline
  with zero Meko turns spent. The UI badge always shows which mode is active.
- **Meko mode:** paste a Meko Cloud API key (`mko_tkn_…`) and datapack in the
  app's *Meko connection* tab; agent calls then go through MCP at
  `https://mcp.mekodata.ai/mcp`. `scripts/seed-meko.mjs` seeds the datapack
  with runbooks, policy and the 8 December fixes in one run. If a Meko call
  fails, the app says so and stays in mock mode — nothing is silently faked.
  The adapter's argument shapes were verified against the live server's
  `tools/list` (49 tools) on 2026-12-14 — including the dedicated
  `memory_promote` tool and the `conversation_id` every call needs for
  trace nesting. Live tool calls themselves are reserved for the demo and
  judging, to protect the non-renewing free tier.

## Run it

Static web app, no build step, no dependencies:

```sh
cd app
python3 -m http.server 8000
# open http://localhost:8000
```

Click **Run full demo (16 tickets)**, or open tickets one by one. **Reset
demo** restores the exact seed state for judges.

## Tests

```sh
node --test tests/oncefixed.test.mjs   # 11 unit/integration tests
```

Covers triage calibration (every repeat's top memory is its true cluster;
novel tickets are never classified known), live learning (#2051 → #2052),
policy review (the $4,800 refund is flagged for human approval), token
accounting, trace/artifact/conversation write-back, and reset. A Playwright
E2E script (`tests/e2e.mjs`) clicks through every page and function —
22 checks, screenshots in `screenshots/`.

## Architecture

```
index.html + css/style.css     UI: inbox, ticket workspace, memory explorer,
                               impact dashboard, Meko connection
js/data.mjs                    seed: 16 tickets, 8 shared fixes, 6 runbooks, policy
js/core.mjs                    pure logic: TF-IDF search, triage bands,
                               token accounting, metrics (shared browser/tests)
js/context.mjs                 context adapter: MockContext | MekoContext (MCP)
js/agents.mjs                  Triage / Resolver / Reviewer pipeline + traces
js/app.js                      UI wiring, localStorage persistence
scripts/seed-meko.mjs          one-time datapack seeding for Meko mode
tests/                         unit/integration + E2E
```

Drafts are composed deterministically from retrieved context (the proven fix
or the runbook), so the demo is reproducible and every sentence is traceable
to a source in the datapack. An LLM can be dropped into the Resolver behind
the same interface without changing the memory, trace or promotion flow.

## License

MIT. Demo data is synthetic; any resemblance to real customers is invented.
