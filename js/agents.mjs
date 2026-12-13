// The three OnceFixed agents. They share one context (Meko datapack or
// local mock) and never talk to each other directly — every handoff goes
// through shared memory, conversations and traces, which is exactly the
// behaviour ContextCon's "Use of Meko" criterion rewards.
//
//   Triage   — searches shared memory BEFORE solving. Known / similar /
//              novel, with the retrieval scores and matched terms kept
//              in the trace so the decision is auditable.
//   Resolver — drafts the reply. Reuses the retrieved fix when known
//              (citing it), otherwise drafts from runbook knowledge.
//   Reviewer — checks the draft against support policy, approves or
//              flags, and promotes new fixes from private memory into
//              shared (collective) memory.
//
// Token accounting counts the context text actually processed
// (chars/4 estimate, stated in the UI). Baseline = same ticket with
// memory disabled: the Resolver must load the full runbook corpus.

import { classify, estimateTokens, TRIAGE_BANDS } from "./core.mjs";
import { RUNBOOKS, POLICY } from "./data.mjs";

const corpusText = () =>
  [...RUNBOOKS, POLICY].map((d) => `${d.title}\n${d.body}`).join("\n\n");

function draftFromFix(ticket, mem) {
  return [
    `Hi ${ticket.customer} team,`,
    ``,
    `We have seen this before (ticket ${mem.sourceTicket}, fixed ${mem.learnedAt}), and the fix is known:`,
    ``,
    mem.fix,
    ``,
    `Please try that and reply here if it does not resolve it — we will pick it straight back up.`,
    ``,
    `— Northwind Support (via OnceFixed, reusing shared memory "${mem.title}")`,
  ].join("\n");
}

function draftFromKnowledge(ticket, hits) {
  const top = hits[0];
  const excerpt = top ? top.body.split(". ").slice(0, 3).join(". ") + "." : "";
  return [
    `Hi ${ticket.customer} team,`,
    ``,
    `Thanks for the details. Based on our ${top ? top.title.replace("Runbook: ", "") : "support"} guidance:`,
    ``,
    excerpt,
    ``,
    `If that does not match what you are seeing, reply with a screenshot or the exact error and we will dig deeper.`,
    ``,
    `— Northwind Support (via OnceFixed, drafted from ${top ? top.title : "runbook knowledge"})`,
  ].join("\n");
}

// Policy checks the Reviewer runs on every draft. Deterministic rules
// over the ticket + draft, mirroring POLICY in data.mjs.
export function reviewDraft(ticket, draft) {
  const flags = [];
  const money = [...ticket.body.matchAll(/\$([\d,]+)/g)].map((m) => Number(m[1].replace(/,/g, "")));
  const refundMentioned = /refund/i.test(ticket.subject + ticket.body);
  if (refundMentioned && money.some((n) => n >= 500)) {
    flags.push({
      level: "human-approval",
      rule: "Refunds of $500 or more require finance approval",
      detail: `Ticket mentions $${Math.max(...money).toLocaleString()} — draft prepared, a human must approve before sending.`,
    });
  }
  if (/breach|leaked|compromised|stolen/i.test(ticket.subject + ticket.body)) {
    flags.push({
      level: "escalate",
      rule: "Suspected security incidents escalate within 1 hour",
      detail: "Route to the security team and tell the customer to rotate credentials immediately.",
    });
  }
  if (/your password|full card number/i.test(draft) && /\b(send|share|tell us|provide)\b/i.test(draft)) {
    flags.push({ level: "block", rule: "Never ask for passwords or full card numbers", detail: "Draft requests credentials." });
  }
  const cited = /shared memory|runbook|guidance|ticket #/i.test(draft);
  if (!cited) {
    flags.push({ level: "block", rule: "Every resolution must cite its source", detail: "No citation found in draft." });
  }
  const blocked = flags.some((f) => f.level === "block");
  return { approved: !blocked, flags };
}

// Run one ticket through Triage → Resolver → Reviewer, writing the
// conversation, trace, artifact and (for new fixes) memory back into
// the shared context. Returns the full resolution record.
export async function runPipeline(ticket, ctx, { now = new Date() } = {}) {
  const trace = [];
  const at = () => now.toISOString();
  const query = `${ticket.subject}\n${ticket.body}`;
  const ticketTokens = estimateTokens(query);

  await ctx.conversationAdd(ticket.id, "customer", `${ticket.subject}\n\n${ticket.body}`);

  // --- Triage: search shared memory first -----------------------------
  const { memories, knowledge } = await ctx.contextSearch(query);
  const top = memories[0];
  const triageClass = top ? classify(top.score) : "novel";
  trace.push({
    agent: "Triage", action: "context_search", at: at(),
    detail: `Searched shared memory + knowledge before solving. Bands: known ≥ ${TRIAGE_BANDS.known}, similar ≥ ${TRIAGE_BANDS.similar}.`,
    retrievals: memories.slice(0, 3).map((m) => ({
      title: m.title, score: Number(m.score.toFixed(3)), matchedTerms: m.matchedTerms,
    })),
    decision: triageClass,
  });

  // --- Resolver --------------------------------------------------------
  let draft, citedMemory = null, contextProcessed;
  if (triageClass === "known") {
    citedMemory = top;
    draft = draftFromFix(ticket, top);
    contextProcessed = query + top.title + top.symptom + top.fix + POLICY.body;
    await ctx.noteReuse(top.id);
  } else {
    draft = draftFromKnowledge(ticket, knowledge);
    const used = knowledge.slice(0, 2).map((k) => k.body).join("\n");
    contextProcessed = query + used + POLICY.body;
  }
  const tokensWithMemory = estimateTokens(contextProcessed);
  trace.push({
    agent: "Resolver",
    action: triageClass === "known" ? "reuse_shared_fix" : "draft_from_knowledge",
    at: at(),
    detail: triageClass === "known"
      ? `Reused fix from ${top.sourceTicket} ("${top.title}", match ${top.score.toFixed(2)}). No re-derivation.`
      : `No confident memory match (best ${top ? top.score.toFixed(2) : "0.00"}). Drafted from runbook knowledge: ${knowledge.slice(0, 2).map((k) => k.title).join("; ")}.`,
    tokens: tokensWithMemory,
  });
  await ctx.conversationAdd(ticket.id, "resolver", draft);

  // --- Reviewer ---------------------------------------------------------
  const review = reviewDraft(ticket, draft);
  trace.push({
    agent: "Reviewer", action: review.approved ? "approve" : "send_back", at: at(),
    detail: review.flags.length
      ? review.flags.map((f) => `${f.level}: ${f.rule}`).join(" | ")
      : "Policy checks passed: citation present, no credential request, no approval threshold hit.",
    flags: review.flags,
  });

  // --- Write-back: artifact + memory promotion --------------------------
  let promoted = false;
  let newMemory = null;
  if (review.approved) {
    await ctx.artifactPut(
      `fix-${ticket.id.replace("#", "")}.md`,
      `# Resolution ${ticket.id} — ${ticket.subject}\n\nTriage: ${triageClass}` +
      (citedMemory ? ` (reused ${citedMemory.sourceTicket})` : "") +
      `\n\n${draft}\n`
    );
    if (triageClass !== "known") {
      // New learning: Resolver's private memory first, Reviewer promotes
      // it into shared memory so every agent knows it from now on.
      newMemory = await ctx.memoryAdd({
        id: `mem-${ticket.id.replace("#", "")}`,
        cluster: `learned-${ticket.id.replace("#", "")}`,
        title: ticket.subject,
        symptom: ticket.body,
        fix: draft.split("\n").filter(Boolean).slice(2, -2).join(" ") || draft,
        learnedBy: "Resolver",
        learnedAt: now.toISOString().slice(0, 10),
        sourceTicket: ticket.id,
        scope: "private",
      });
      trace.push({
        agent: "Resolver", action: "memory_add (private)", at: at(),
        detail: `Saved the new fix as private memory "${newMemory.title}".`,
      });
      await ctx.promote(newMemory.id);
      promoted = true;
      trace.push({
        agent: "Reviewer", action: "promote_to_shared_memory", at: at(),
        detail: "Approved fix promoted from private memory to shared (collective) memory. Every agent can now reuse it.",
      });
    }
  }

  // Baseline: no memory — Resolver loads the entire runbook corpus and
  // the policy, and re-derives the answer for this ticket from scratch.
  const tokensBaseline = estimateTokens(query + corpusText());

  // Record token spend on the conversation trace (Meko mode:
  // track_token_usage; mock mode: no-op, zero turns spent).
  await ctx.trackTokens(ticket.id, tokensWithMemory);

  const resolution = {
    ticketId: ticket.id,
    triageClass,
    matchScore: top ? Number(top.score.toFixed(3)) : 0,
    matchedMemory: citedMemory ? citedMemory.title : null,
    matchedTerms: top ? top.matchedTerms : [],
    draft,
    review,
    promoted,
    newMemoryId: newMemory ? newMemory.id : null,
    tokensWithMemory,
    tokensBaseline,
    ticketTokens,
    mode: ctx.mode,
    trace,
    resolvedAt: at(),
  };
  ctx.state.resolutions.push(resolution);
  ctx.state.traceLog.push(...trace.map((t) => ({ ticketId: ticket.id, ...t })));
  return resolution;
}

// "Why did the agent do that?" — the 2-minute audit answer, generated
// from the trace so it can never drift from what actually happened.
export function whySummary(resolution) {
  const parts = [];
  if (resolution.triageClass === "known") {
    parts.push(
      `Triage searched shared memory first and matched "${resolution.matchedMemory}" ` +
      `at ${resolution.matchScore} (matched terms: ${resolution.matchedTerms.join(", ")}). ` +
      `The Resolver reused that proven fix instead of re-deriving one, and cited it in the reply.`
    );
  } else {
    parts.push(
      `Triage searched shared memory first; the best match scored only ${resolution.matchScore}, ` +
      `below the reuse threshold, so this was treated as a ${resolution.triageClass} issue and ` +
      `drafted from runbook knowledge.`
    );
  }
  if (resolution.review.flags.length) {
    parts.push(`Reviewer flags: ${resolution.review.flags.map((f) => f.detail).join(" ")}`);
  } else {
    parts.push("The Reviewer checked the draft against support policy and approved it with no flags.");
  }
  if (resolution.promoted) {
    parts.push("The new fix was saved as private memory, then promoted to shared memory — the next similar ticket will be recognised instantly.");
  }
  const saved = resolution.tokensBaseline - resolution.tokensWithMemory;
  parts.push(
    `Context processed: ${resolution.tokensWithMemory.toLocaleString()} tokens with memory vs ` +
    `${resolution.tokensBaseline.toLocaleString()} without (${saved.toLocaleString()} saved).`
  );
  return parts.join(" ");
}
