// OnceFixed test suite — run with: node --test tests/
// Covers triage calibration, the full agent pipeline, live learning
// (solve → promote → recognise), policy review, token accounting and
// the mock context adapter. Deterministic: no network, no randomness.

import { test } from "node:test";
import assert from "node:assert/strict";
import { TICKETS, SHARED_MEMORY_SEED } from "../js/data.mjs";
import { MockContext, freshState } from "../js/context.mjs";
import { runPipeline, reviewDraft, whySummary } from "../js/agents.mjs";
import { classify, computeMetrics, estimateTokens, searchCorpus } from "../js/core.mjs";

const ticket = (id) => TICKETS.find((t) => t.id === id);

test("seed shape: 16 tickets, 8 shared memories, 10 repeats + 6 novel", () => {
  assert.equal(TICKETS.length, 16);
  assert.equal(SHARED_MEMORY_SEED.length, 8);
  const clusters = new Set(SHARED_MEMORY_SEED.map((m) => m.cluster));
  assert.equal(TICKETS.filter((t) => clusters.has(t.cluster)).length, 10);
  assert.equal(TICKETS.filter((t) => !clusters.has(t.cluster)).length, 6);
});

test("triage calibration: every repeat's top memory is its true cluster", async () => {
  const ctx = new MockContext();
  const clusters = new Set(SHARED_MEMORY_SEED.map((m) => m.cluster));
  for (const t of TICKETS.filter((x) => clusters.has(x.cluster))) {
    const { memories } = await ctx.contextSearch(`${t.subject}\n${t.body}`);
    assert.equal(memories[0].cluster, t.cluster, `${t.id} top match`);
    assert.equal(classify(memories[0].score), "known", `${t.id} classified known (${memories[0].score})`);
  }
});

test("triage calibration: novel tickets are never classified known", async () => {
  const ctx = new MockContext();
  const clusters = new Set(SHARED_MEMORY_SEED.map((m) => m.cluster));
  for (const t of TICKETS.filter((x) => !clusters.has(x.cluster))) {
    const { memories } = await ctx.contextSearch(`${t.subject}\n${t.body}`);
    assert.notEqual(classify(memories[0].score), "known", `${t.id} must not reuse a wrong fix`);
  }
});

test("known ticket reuses the fix, cites it, and counts reuse", async () => {
  const ctx = new MockContext();
  const r = await runPipeline(ticket("#2041"), ctx);
  assert.equal(r.triageClass, "known");
  assert.match(r.draft, /ticket #1042/);
  assert.match(r.draft, /NTP/);
  const mem = ctx.listMemories().find((m) => m.id === "mem-sso-clock");
  assert.equal(mem.timesReused, SHARED_MEMORY_SEED[0].timesReused + 1);
  assert.equal(r.promoted, false);
});

test("live learning: solve #2051, promote, then #2052 is recognised", async () => {
  const ctx = new MockContext();
  const first = await runPipeline(ticket("#2051"), ctx);
  assert.equal(first.triageClass, "novel");
  assert.equal(first.promoted, true);
  const learned = ctx.listMemories().find((m) => m.id === first.newMemoryId);
  assert.equal(learned.scope, "shared");

  const second = await runPipeline(ticket("#2052"), ctx);
  assert.equal(second.triageClass, "known", `#2052 score ${second.matchScore}`);
  assert.match(second.draft, /#2051/);
});

test("reviewer flags the $4,800 refund for human approval", async () => {
  const ctx = new MockContext();
  const r = await runPipeline(ticket("#2054"), ctx);
  assert.equal(r.review.approved, true); // draft is fine; sending needs a human
  assert.ok(r.review.flags.some((f) => f.level === "human-approval"));
});

test("reviewer blocks drafts that ask for credentials or lack citation", () => {
  const t = ticket("#2044");
  assert.equal(reviewDraft(t, "Please send us your password so we can check.").approved, false);
  assert.equal(reviewDraft(t, "Try turning it off and on again.").approved, false);
  assert.equal(reviewDraft(t, "Per the SSO runbook guidance, rotate the SCIM token.").approved, true);
});

test("token accounting: memory always beats baseline; metrics add up", async () => {
  const ctx = new MockContext();
  for (const t of TICKETS) {
    const r = await runPipeline(t, ctx);
    assert.ok(r.tokensWithMemory < r.tokensBaseline, `${t.id} saves tokens`);
    assert.ok(r.tokensWithMemory > 0);
  }
  const m = computeMetrics(ctx.state.resolutions);
  assert.equal(m.total, 16);
  assert.equal(m.repeats, 11); // 10 seeded repeats + learned #2052
  assert.equal(m.tokensSaved, m.tokensWithout - m.tokensWith);
  assert.ok(m.tokensSavedPct >= 60, `saved ${m.tokensSavedPct}%`);
  assert.equal(m.promoted, 5);
});

test("every resolution writes conversation, artifact and a full trace", async () => {
  const ctx = new MockContext();
  const r = await runPipeline(ticket("#2047"), ctx);
  assert.equal(ctx.conversationsFor("#2047").length, 2);
  assert.equal(ctx.listArtifacts().length, 1);
  assert.match(ctx.listArtifacts()[0].name, /fix-2047\.md/);
  const agents = r.trace.map((t) => t.agent);
  assert.deepEqual(agents.slice(0, 3), ["Triage", "Resolver", "Reviewer"]);
  assert.match(whySummary(r), /shared memory/);
  assert.match(whySummary(r), /tokens/);
});

test("reset restores the exact seed state", async () => {
  const ctx = new MockContext();
  await runPipeline(ticket("#2041"), ctx);
  const fresh = freshState();
  assert.equal(fresh.memories.length, 8);
  assert.equal(fresh.resolutions.length, 0);
  assert.equal(fresh.memories[0].timesReused, SHARED_MEMORY_SEED[0].timesReused);
});

test("search is deterministic and explainable (matched terms)", () => {
  const docs = SHARED_MEMORY_SEED;
  const q = "assertion expired SAML login";
  const a = searchCorpus(q, docs, (m) => `${m.title} ${m.symptom} ${m.fix}`);
  const b = searchCorpus(q, docs, (m) => `${m.title} ${m.symptom} ${m.fix}`);
  assert.deepEqual(a.map((x) => x.score), b.map((x) => x.score));
  assert.ok(a[0].matchedTerms.length > 0);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens(""), 0);
});
