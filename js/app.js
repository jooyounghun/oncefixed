import { TICKETS } from "./data.mjs";
import { MockContext, MekoContext, freshState } from "./context.mjs";
import { runPipeline, whySummary } from "./agents.mjs";
import { computeMetrics, formatUsd } from "./core.mjs";

const LS_KEY = "oncefixed-state-v1";
let ctx = new MockContext(loadState());
let selectedId = null;
let filter = "";

function loadState() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    return raw ? JSON.parse(raw) : freshState();
  } catch { return freshState(); }
}
function save() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(ctx.state)); } catch {}
}
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const resolutionFor = (id) => ctx.state.resolutions.find((r) => r.ticketId === id);

// ---------- tabs ----------
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === tab));
    document.querySelectorAll(".page").forEach((p) => p.classList.toggle("active", p.id === `page-${tab.dataset.page}`));
    renderAll();
  });
});

// ---------- inbox ----------
function pillFor(ticket) {
  const r = resolutionFor(ticket.id);
  if (!r) return `<span class="pill pill-open">open</span>`;
  const label = { known: `Seen before · ${Math.round(r.matchScore * 100)}% match`, similar: "Similar — checked memory", novel: "Novel — learned" }[r.triageClass];
  return `<span class="pill pill-${r.triageClass}">${label}</span>` +
    (r.review.flags.length ? ` <span class="pill pill-flag">⚑ ${r.review.flags[0].level}</span>` : "");
}

function renderTicketList() {
  const list = $("#ticket-list");
  const tickets = TICKETS.filter((t) =>
    !filter || `${t.id} ${t.subject} ${t.customer} ${t.body}`.toLowerCase().includes(filter));
  list.innerHTML = tickets.length ? tickets.map((t) => `
    <li class="ticket-item ${t.id === selectedId ? "selected" : ""}" data-id="${t.id}" tabindex="0">
      <div class="meta"><span>${t.id}</span><span>${esc(t.customer)}</span><span>${esc(t.plan)}</span>
      ${t.priority === "High" ? '<span class="pill pill-high">High</span>' : ""}</div>
      <div class="subj">${esc(t.subject)}</div>
      <div class="meta">${pillFor(t)}<span>${esc(t.received)}</span></div>
    </li>`).join("")
    : `<li class="muted">No tickets match “${esc(filter)}”.</li>`;
  list.querySelectorAll(".ticket-item").forEach((el) => {
    const open = () => { selectedId = el.dataset.id; renderTicketList(); renderDetail(); };
    el.addEventListener("click", open);
    el.addEventListener("keydown", (e) => { if (e.key === "Enter") open(); });
  });
}

function renderDetail() {
  const el = $("#ticket-detail");
  const ticket = TICKETS.find((t) => t.id === selectedId);
  if (!ticket) {
    el.innerHTML = `<p class="muted empty">Select a ticket to see the three agents work it — with the full decision trace.</p>`;
    return;
  }
  const r = resolutionFor(ticket.id);
  el.innerHTML = `
    <h2>${ticket.id} — ${esc(ticket.subject)}</h2>
    <p class="muted">${esc(ticket.customer)} · ${esc(ticket.plan)} plan · ${esc(ticket.priority)} priority · received ${esc(ticket.received)}</p>
    <div class="ticket-body">${esc(ticket.body)}</div>
    <div class="agent-flow">
      <span class="agent-chip ${r ? "done" : ""}">1 · Triage — search memory first</span> →
      <span class="agent-chip ${r ? "done" : ""}">2 · Resolver — reuse or draft</span> →
      <span class="agent-chip ${r ? "done" : ""}">3 · Reviewer — policy + promote</span>
    </div>
    ${r ? resolutionHtml(r) : `<button id="btn-run" class="btn btn-primary">Run the three agents on ${ticket.id}</button>
      <p class="muted">Triage will search the shared datapack before anyone drafts a word.</p>`}`;
  const btn = $("#btn-run");
  if (btn) btn.addEventListener("click", async () => {
    btn.disabled = true; btn.textContent = "Agents working…";
    await runPipeline(ticket, ctx);
    save(); renderAll();
  });
}

function resolutionHtml(r) {
  const saved = r.tokensBaseline - r.tokensWithMemory;
  const savedPct = Math.round((saved / r.tokensBaseline) * 100);
  return `
    <h3>Draft reply ${r.review.flags.length ? '<span class="pill pill-flag">⚑ needs human approval</span>' : '<span class="pill pill-known">approved</span>'}</h3>
    <div class="draft">${esc(r.draft)}</div>
    <div class="token-line">
      <span>Context processed<br><b>${r.tokensWithMemory.toLocaleString()}</b> tokens with memory</span>
      <span>Baseline (no memory)<br><b>${r.tokensBaseline.toLocaleString()}</b> tokens</span>
      <span>Saved<br><b>${saved.toLocaleString()}</b> tokens (${savedPct}%)</span>
    </div>
    <h3>Why did the agents do that?</h3>
    <div class="why">${esc(whySummary(r))}</div>
    <h3>Decision trace</h3>
    <ol class="trace">${r.trace.map((t) => `
      <li><span class="agent">${esc(t.agent)}</span> <span class="action">${esc(t.action)}</span><br>
      ${esc(t.detail)}
      ${t.retrievals ? `<ul class="retrievals">${t.retrievals.map((x) =>
        `<li>${esc(x.title)} — score ${x.score.toFixed(2)} · matched: ${esc(x.matchedTerms.join(", ") || "—")}</li>`).join("")}</ul>` : ""}
      ${t.flags?.length ? `<br>${t.flags.map((f) => `<span class="flag">⚑ ${esc(f.level)}:</span> ${esc(f.detail)}`).join("<br>")}` : ""}
      </li>`).join("")}
    </ol>`;
}

// ---------- memory explorer ----------
function memoryCard(m) {
  return `<div class="memory-card">
    <h4>${esc(m.title)}</h4>
    <p><strong>Symptom:</strong> ${esc(m.symptom)}</p>
    <p><strong>Fix:</strong> ${esc(m.fix)}</p>
    <p class="meta">Learned by ${esc(m.learnedBy)} · ${esc(m.learnedAt)} · from ticket ${esc(m.sourceTicket)} · reused ${m.timesReused || 0}×
    ${m.scope === "private" ? ` · <button class="btn" data-promote="${m.id}">Promote to shared</button>` : ""}</p>
  </div>`;
}
function renderMemory() {
  const shared = ctx.listMemories().filter((m) => m.scope === "shared");
  const priv = ctx.listMemories().filter((m) => m.scope === "private");
  $("#shared-count").textContent = `(${shared.length})`;
  $("#private-count").textContent = `(${priv.length})`;
  $("#shared-memory").innerHTML = shared.map(memoryCard).join("") || `<p class="muted">None yet.</p>`;
  $("#private-memory").innerHTML = priv.map(memoryCard).join("") ||
    `<p class="muted">None waiting. New fixes land here first, then the Reviewer promotes them.</p>`;
  $("#artifacts").innerHTML = ctx.listArtifacts().length
    ? ctx.listArtifacts().map((a) => `<div class="artifact"><span><code>${esc(a.name)}</code> v${a.version}</span><span class="muted">${esc(a.at.slice(0, 16).replace("T", " "))}</span></div>`).join("")
    : `<p class="muted">Resolve a ticket to create the first fix write-up artifact.</p>`;
  document.querySelectorAll("[data-promote]").forEach((b) =>
    b.addEventListener("click", async () => { await ctx.promote(b.dataset.promote); save(); renderAll(); }));
}

// ---------- dashboard ----------
function renderDashboard() {
  const m = computeMetrics(ctx.state.resolutions);
  const el = $("#dashboard-body");
  if (!m.total) {
    el.innerHTML = `<p class="muted">No tickets resolved yet. Run the full demo or resolve tickets from the inbox — the numbers here are computed from those actual runs, never hard-coded.</p>`;
    return;
  }
  const maxTok = Math.max(m.avgTokensWith, m.avgTokensWithout, 1);
  el.innerHTML = `
    <div class="stat-grid">
      <div class="stat"><div class="num">${m.repeatRatePct}%</div><div class="label">repeat-resolution rate (${m.repeats} of ${m.total} tickets recognised from shared memory)</div></div>
      <div class="stat"><div class="num">${m.tokensSavedPct}%</div><div class="label">fewer context tokens vs no-memory baseline (${m.tokensSaved.toLocaleString()} tokens saved)</div></div>
      <div class="stat"><div class="num">${formatUsd(m.costSavedUsd)}</div><div class="label">LLM cost saved on this batch at $1.00 / 1M tokens — scales with ticket volume</div></div>
      <div class="stat"><div class="num">${m.promoted}</div><div class="label">new fixes promoted to shared memory during this session</div></div>
    </div>
    <h3>Average context tokens per ticket</h3>
    <div class="bar-row"><span>With shared memory</span><div class="bar"><div class="bar-with" style="width:${(m.avgTokensWith / maxTok) * 100}%"></div></div><b>${m.avgTokensWith.toLocaleString()}</b></div>
    <div class="bar-row"><span>Baseline, no memory</span><div class="bar"><div class="bar-without" style="width:${(m.avgTokensWithout / maxTok) * 100}%"></div></div><b>${m.avgTokensWithout.toLocaleString()}</b></div>
    <h3>Per-ticket results</h3>
    <table><thead><tr><th>Ticket</th><th>Triage</th><th>Match</th><th>Tokens (memory)</th><th>Tokens (baseline)</th><th>Saved</th></tr></thead>
    <tbody>${ctx.state.resolutions.map((r) => `<tr>
      <td>${r.ticketId}</td><td><span class="pill pill-${r.triageClass}">${r.triageClass}</span></td>
      <td>${r.matchScore.toFixed(2)}</td><td>${r.tokensWithMemory.toLocaleString()}</td>
      <td>${r.tokensBaseline.toLocaleString()}</td><td>${(r.tokensBaseline - r.tokensWithMemory).toLocaleString()}</td></tr>`).join("")}
    </tbody></table>
    <h3>The SQL behind these numbers</h3>
    <p class="muted">In Meko mode this runs against the Postgres (AMP) database inside the datapack; in mock mode the identical aggregation runs locally over the same resolution records.</p>
    <div class="sql">SELECT triage_class,
       COUNT(*)                              AS tickets,
       ROUND(AVG(tokens_with_memory))        AS avg_tokens_memory,
       ROUND(AVG(tokens_baseline))           AS avg_tokens_baseline,
       SUM(tokens_baseline - tokens_with_memory) AS tokens_saved
FROM   resolutions
GROUP  BY triage_class
ORDER  BY tickets DESC;</div>`;
}

// ---------- settings / mode ----------
function renderMode() {
  const badge = $("#mode-badge");
  if (ctx.mode === "meko") {
    badge.textContent = "Meko Cloud connected";
    badge.className = "badge badge-meko";
    $("#footer-mode").textContent = "Context: Meko Cloud datapack via MCP.";
  } else {
    badge.textContent = "Mock context (local)";
    badge.className = "badge badge-mock";
    $("#footer-mode").textContent = "Context: local mock — connect Meko in the Meko connection tab.";
  }
}

$("#meko-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const key = $("#meko-key").value.trim();
  const datapack = $("#meko-datapack").value.trim() || "oncefixed-support";
  const status = $("#meko-status");
  if (!key) { status.textContent = "Paste an API key first (Settings > API Keys in Meko Cloud)."; return; }
  status.textContent = "Connecting to Meko Cloud…";
  try {
    const meko = await new MekoContext({ apiKey: key, datapackId: datapack }).init();
    meko.state = ctx.state; meko.local.state = ctx.state;
    ctx = meko;
    status.textContent = `Connected. Datapack "${datapack}" is now the shared context for all three agents.`;
  } catch (err) {
    status.textContent = `Connection failed (${err.message}). Staying in mock mode — nothing was faked.`;
  }
  renderAll();
});
$("#btn-mock").addEventListener("click", () => {
  ctx = new MockContext(ctx.state);
  $("#meko-status").textContent = "Mock mode: identical interface, local store, zero Meko turns spent.";
  renderAll();
});

// ---------- global actions ----------
$("#ticket-search").addEventListener("input", (e) => { filter = e.target.value.trim().toLowerCase(); renderTicketList(); });
$("#btn-reset").addEventListener("click", () => {
  const mode = ctx.mode;
  ctx = new MockContext(freshState());
  if (mode === "meko") $("#meko-status").textContent = "Demo reset to seed state (mock). Reconnect Meko to continue on the datapack.";
  selectedId = null; save(); renderAll();
});
$("#btn-run-all").addEventListener("click", async (e) => {
  const btn = e.target;
  btn.disabled = true;
  for (const ticket of TICKETS) {
    if (!resolutionFor(ticket.id)) {
      btn.textContent = `Running ${ticket.id}…`;
      await runPipeline(ticket, ctx);
      save(); renderTicketList();
    }
  }
  btn.disabled = false;
  btn.textContent = "▶ Run full demo (16 tickets)";
  selectedId = "#2052";
  renderAll();
  document.querySelector('[data-page="dashboard"]').click();
});

function renderAll() {
  renderMode(); renderTicketList(); renderDetail(); renderMemory(); renderDashboard();
}
renderAll();
