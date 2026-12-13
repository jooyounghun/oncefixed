// Context layer adapter — the heart of OnceFixed.
//
// Every agent reads and writes through ONE interface with two
// implementations:
//   MockContext  — local, deterministic, zero-cost. Default mode so the
//                  demo and development never burn the Meko free tier
//                  (500 turns total, non-renewing).
//   MekoContext  — real Meko Cloud over MCP (https://mcp.mekodata.ai/mcp,
//                  Bearer mko_tkn_ key). Enabled by pasting a key in
//                  Settings. Same datapack holds conversations, memory,
//                  knowledge, traces and artifacts for all three agents.
//
// The UI always shows which mode is active. Nothing is silently faked:
// if Meko calls fail, the app says so and falls back visibly.

import { searchCorpus } from "./core.mjs";
import { RUNBOOKS, POLICY, SHARED_MEMORY_SEED } from "./data.mjs";

export function freshState() {
  return {
    memories: SHARED_MEMORY_SEED.map((m) => ({ ...m, scope: "shared" })),
    conversations: [], // {ticketId, role, text, at}
    artifacts: [],     // {name, content, at, version}
    resolutions: [],   // completed pipeline runs (metrics source)
    traceLog: [],      // append-only decision trace across tickets
  };
}

// Title and symptom are weighted double: they are the customer's own
// words for the problem, which is what future tickets will resemble.
const memoryText = (m) => `${m.title} ${m.title} ${m.symptom} ${m.symptom} ${m.fix}`;
const knowledgeDocs = [...RUNBOOKS, POLICY];

export class MockContext {
  constructor(state) {
    this.mode = "mock";
    this.state = state || freshState();
  }

  async contextSearch(query) {
    const shared = this.state.memories.filter((m) => m.scope === "shared");
    const memories = searchCorpus(query, shared, memoryText).map((r) => ({
      ...r.doc, score: r.score, matchedTerms: r.matchedTerms,
    }));
    const knowledge = searchCorpus(query, knowledgeDocs, (d) => `${d.title} ${d.body}`)
      .map((r) => ({ id: r.doc.id, title: r.doc.title, body: r.doc.body, score: r.score, matchedTerms: r.matchedTerms }));
    return { memories, knowledge };
  }

  async memoryAdd(entry) {
    const mem = { timesReused: 0, ...entry };
    this.state.memories.push(mem);
    return mem;
  }

  async promote(memoryId) {
    const mem = this.state.memories.find((m) => m.id === memoryId);
    if (!mem) throw new Error(`memory ${memoryId} not found`);
    mem.scope = "shared";
    mem.promotedAt = new Date().toISOString();
    return mem;
  }

  async noteReuse(memoryId) {
    const mem = this.state.memories.find((m) => m.id === memoryId);
    if (mem) mem.timesReused = (mem.timesReused || 0) + 1;
  }

  async conversationAdd(ticketId, role, text) {
    this.state.conversations.push({ ticketId, role, text, at: new Date().toISOString() });
  }

  async artifactPut(name, content) {
    const version = this.state.artifacts.filter((a) => a.name === name).length + 1;
    const art = { name, content, version, at: new Date().toISOString() };
    this.state.artifacts.push(art);
    return art;
  }

  async trackTokens() { /* mock mode: no Meko turns spent */ }

  listMemories() { return this.state.memories; }
  listArtifacts() { return this.state.artifacts; }
  conversationsFor(ticketId) { return this.state.conversations.filter((c) => c.ticketId === ticketId); }
}

// ---------------------------------------------------------------------
// Meko Cloud via MCP (JSON-RPC 2.0 over HTTPS, streamable HTTP).
//
// Argument shapes verified 2026-12-14 against the live server's
// tools/list (49 tools; schemas saved in
// ../../verification/meko-tools-list-2026-12-14.json). Every tool schema
// is additionalProperties:false, so only documented arguments are sent.
// Key facts that shaped this code:
//   - Almost every tool requires a conversation_id (UUID from
//     conversation_create) for trace nesting — so a conversation is
//     created per ticket BEFORE searching or writing.
//   - datapack_id is a UUID, not a name: a name given in Settings is
//     resolved via datapack_search (created via datapack_create if
//     absent) during init().
//   - memory_add takes `text` (not content) and `metadata` as a JSON
//     string; promotion is the dedicated memory_promote tool, which
//     needs the memory UUIDs returned by memory_add.
//   - conversation_add_message stores one input/output pair per turn,
//     so the customer message and the Resolver draft are paired.
//   - artifact_put takes filename + content_base64 + content_type.
//   - Meko rejects requests without a User-Agent header. Node sends
//     "oncefixed/1.0"; browsers forbid overriding User-Agent and send
//     their own, which also satisfies the requirement.
//
// Live tools/call has NOT been exercised yet (free tier is 500 turns,
// non-renewing — reserved for demo/judging). Response parsing below is
// defensive about where IDs appear in tool results.
const AGENT_ID = "oncefixed";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function pickId(result, keys) {
  if (!result || typeof result !== "object") return null;
  for (const k of keys) if (typeof result[k] === "string" && result[k]) return result[k];
  for (const v of Object.values(result)) {
    if (v && typeof v === "object") {
      const found = pickId(v, keys);
      if (found) return found;
    }
  }
  return null;
}

function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export class MekoContext {
  constructor({ apiKey, datapackId, endpoint = "https://mcp.mekodata.ai/mcp" }) {
    this.mode = "meko";
    this.apiKey = apiKey;
    this.datapackName = datapackId; // name or UUID as entered in Settings
    this.datapackId = UUID_RE.test(datapackId || "") ? datapackId : null;
    this.endpoint = endpoint;
    this.rpcId = 0;
    this.sessionId = null;
    this.local = new MockContext(); // mirrors state for UI lists/metrics
    this.state = this.local.state;
    this.conversations = new Map(); // ticketId -> conversation UUID
    this.pendingInput = new Map();  // ticketId -> customer text awaiting a draft
    this.remoteMemoryIds = new Map(); // local memory id -> Meko memory UUID
    this.currentTicketId = null;
  }

  async rpc(method, params, { notification = false } = {}) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${this.apiKey}`,
      "User-Agent": "oncefixed/1.0",
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    const payload = { jsonrpc: "2.0", method, params };
    if (!notification) payload.id = ++this.rpcId;
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    if (!res.ok) throw new Error(`Meko MCP HTTP ${res.status}`);
    if (notification) return null;
    const text = await res.text();
    // Streamable HTTP may answer as SSE; take the last data: line.
    const line = text.startsWith("event:") || text.includes("\ndata:")
      ? text.split("\n").filter((l) => l.startsWith("data:")).pop()?.slice(5)
      : text;
    const json = JSON.parse(line);
    if (json.error) throw new Error(`Meko MCP error: ${json.error.message || JSON.stringify(json.error)}`);
    return json.result;
  }

  async init() {
    await this.rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "oncefixed", version: "1.0.0" },
    });
    await this.rpc("notifications/initialized", {}, { notification: true });
    await this.resolveDatapack();
    return this;
  }

  // datapack_id arguments must be UUIDs. Resolve the Settings name to a
  // UUID, creating the datapack if it does not exist yet.
  async resolveDatapack() {
    if (this.datapackId) return this.datapackId;
    const name = this.datapackName || "oncefixed-support";
    const found = await this.callTool("datapack_search", { name });
    let id = pickId(found, ["datapack_id", "id"]);
    if (!id || !UUID_RE.test(id)) {
      const created = await this.callTool("datapack_create", {
        name,
        description: "OnceFixed shared support context: conversations, memory, knowledge, traces and artifacts for Triage, Resolver and Reviewer agents.",
      });
      id = pickId(created, ["datapack_id", "id"]);
    }
    if (!id || !UUID_RE.test(id)) {
      throw new Error(`Could not resolve datapack "${name}" to a UUID`);
    }
    this.datapackId = id;
    return id;
  }

  async callTool(name, args) {
    const result = await this.rpc("tools/call", { name, arguments: args });
    if (result?.isError) {
      const msg = result.content?.find((c) => c.type === "text")?.text;
      throw new Error(`Meko tool ${name} failed: ${msg || "unknown error"}`);
    }
    const text = result?.content?.find((c) => c.type === "text")?.text;
    try { return JSON.parse(text); } catch { return text; }
  }

  // One conversation per ticket, created before any search/write so its
  // UUID can nest every later call in the same trace.
  async ensureConversation(ticketId, title) {
    if (this.conversations.has(ticketId)) return this.conversations.get(ticketId);
    const result = await this.callTool("conversation_create", {
      agent_id: AGENT_ID,
      title: title || `Ticket ${ticketId}`,
      session_id: `oncefixed-${String(ticketId).replace("#", "")}`,
      datapack_id: this.datapackId,
    });
    const id = pickId(result, ["conversation_id", "id"]);
    if (!id) throw new Error("conversation_create returned no conversation id");
    this.conversations.set(ticketId, id);
    return id;
  }

  async currentConversation() {
    const ticketId = this.currentTicketId || "session";
    return this.ensureConversation(ticketId, ticketId === "session" ? "OnceFixed session" : undefined);
  }

  async contextSearch(query) {
    const conversationId = await this.currentConversation();
    // Real hybrid search in Meko (memory + knowledge + conversations);
    // the local mirror supplies scores/terms for the trace UI.
    const [remote, local] = await Promise.all([
      this.callTool("context_search", {
        query,
        conversation_id: conversationId,
        agent_id: AGENT_ID,
        datapack_id: this.datapackId,
      }),
      this.local.contextSearch(query),
    ]);
    return { ...local, remote };
  }

  async memoryAdd(entry) {
    const conversationId = await this.currentConversation();
    const result = await this.callTool("memory_add", {
      text: `${entry.title}\nSymptom: ${entry.symptom}\nFix: ${entry.fix}`,
      conversation_id: conversationId,
      agent_id: AGENT_ID,
      datapack_id: this.datapackId,
      metadata: JSON.stringify({
        scope: entry.scope, cluster: entry.cluster, source_ticket: entry.sourceTicket,
      }),
    });
    const remoteId = pickId(result, ["memory_id", "id"]);
    if (remoteId) this.remoteMemoryIds.set(entry.id, remoteId);
    const mem = await this.local.memoryAdd(entry);
    if (remoteId) mem.remoteId = remoteId;
    return mem;
  }

  async promote(memoryId) {
    const mem = this.state.memories.find((m) => m.id === memoryId);
    const remoteId = this.remoteMemoryIds.get(memoryId) || mem?.remoteId;
    if (!remoteId) {
      throw new Error(
        `Cannot promote "${memoryId}" in Meko: no Meko memory UUID is known for it ` +
        `(memory_promote needs UUIDs returned by memory_add).`
      );
    }
    const conversationId = await this.currentConversation();
    // Dedicated promotion: private agent memory -> shared knowledge base.
    await this.callTool("memory_promote", {
      conversation_id: conversationId,
      memory_ids: [remoteId],
      agent_id: AGENT_ID,
      datapack_id: this.datapackId,
    });
    return this.local.promote(memoryId);
  }

  async noteReuse(memoryId) { return this.local.noteReuse(memoryId); }

  async conversationAdd(ticketId, role, text) {
    this.currentTicketId = ticketId;
    const conversationId = await this.ensureConversation(ticketId);
    if (role === "customer") {
      // Held until the Resolver draft completes the input/output pair.
      this.pendingInput.set(ticketId, text);
    } else {
      const input = this.pendingInput.get(ticketId) || `Ticket ${ticketId}`;
      this.pendingInput.delete(ticketId);
      await this.callTool("conversation_add_message", {
        conversation_id: conversationId,
        input,
        output: text,
        agent_id: AGENT_ID,
        datapack_id: this.datapackId,
        reasoning: "Resolver draft composed from shared memory / runbook knowledge retrieved by Triage; Reviewer policy check follows.",
        plan: [
          "Search shared memory before solving (Triage)",
          "Draft reply citing the retrieved fix or runbook (Resolver)",
          "Check draft against support policy (Reviewer)",
        ],
      });
    }
    return this.local.conversationAdd(ticketId, role, text);
  }

  async artifactPut(name, content) {
    const conversationId = await this.currentConversation();
    await this.callTool("artifact_put", {
      filename: name,
      content_base64: toBase64(content),
      content_type: name.endsWith(".md") ? "text/markdown" : "text/plain",
      conversation_id: conversationId,
      agent_id: AGENT_ID,
      datapack_id: this.datapackId,
    });
    return this.local.artifactPut(name, content);
  }

  async trackTokens(ticketId, totalTokens) {
    const conversationId = await this.ensureConversation(ticketId);
    await this.callTool("track_token_usage", {
      conversation_id: conversationId,
      name: "OnceFixed resolution",
      total_tokens: totalTokens,
      datapack_id: this.datapackId,
    });
  }

  listMemories() { return this.local.listMemories(); }
  listArtifacts() { return this.local.listArtifacts(); }
  conversationsFor(ticketId) { return this.local.conversationsFor(ticketId); }
}
