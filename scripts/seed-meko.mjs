// Seed a real Meko datapack with OnceFixed's runbooks, policy and the
// 8 December fixes — run ONCE when a Meko API key exists, so demo and
// judging spend the free tier (500 turns, non-renewing) on live agent
// runs, not on setup. Re-running re-adds the seed memories (knowledge
// documents are deduplicated by content hash), so run it once.
//
// Argument shapes verified 2026-12-14 against the live server's
// tools/list (49 tools; see
// ../../verification/meko-tools-list-2026-12-14.json):
//   - datapack_id arguments are UUIDs; init() resolves the name below
//     via datapack_search / datapack_create.
//   - Every write needs a conversation_id, so one seed conversation is
//     created first and reused.
//   - knowledgebase_upload_document only returns a presigned S3 URL:
//     filename, size, content_hash (SHA-256 hex), conversation_id and
//     content_head_base64 (first 3072 bytes) go in; the file bytes are
//     then POSTed as multipart/form-data (fields in order, file last).
//   - memory_add takes `text` + JSON-string `metadata`; the December
//     fixes are shared memory, so each is then promoted with the
//     dedicated memory_promote tool.
//
// Usage:
//   MEKO_API_KEY=mko_tkn_... MEKO_DATAPACK=oncefixed-support node scripts/seed-meko.mjs
//
// The key is read from the environment only — never commit it.

import { createHash } from "node:crypto";
import { RUNBOOKS, POLICY, SHARED_MEMORY_SEED } from "../js/data.mjs";
import { MekoContext } from "../js/context.mjs";

const apiKey = process.env.MEKO_API_KEY;
const datapack = process.env.MEKO_DATAPACK || "oncefixed-support";
if (!apiKey) {
  console.error("Set MEKO_API_KEY (from Meko Cloud > Settings > API Keys).");
  process.exit(1);
}

const meko = await new MekoContext({ apiKey, datapackId: datapack }).init();
console.log(`Connected. Datapack "${datapack}" = ${meko.datapackId}. Seeding…`);

const conversationId = await meko.ensureConversation("seed", "OnceFixed seed");

for (const doc of [...RUNBOOKS, POLICY]) {
  const bytes = Buffer.from(`# ${doc.title}\n\n${doc.body}\n`, "utf8");
  const result = await meko.callTool("knowledgebase_upload_document", {
    filename: `${doc.id}.md`,
    size: bytes.length,
    content_hash: createHash("sha256").update(bytes).digest("hex"),
    conversation_id: conversationId,
    content_head_base64: bytes.subarray(0, 3072).toString("base64"),
    datapack_id: meko.datapackId,
    agent_id: "oncefixed",
  });
  if (result?.already_uploaded) {
    console.log(`knowledge (already uploaded): ${doc.title}`);
    continue;
  }
  if (!result?.url) throw new Error(`No upload URL returned for ${doc.id}: ${JSON.stringify(result)}`);
  const form = new FormData();
  for (const [key, value] of Object.entries(result.fields || {})) form.append(key, value);
  form.append("file", new Blob([bytes], { type: "text/markdown" }), `${doc.id}.md`);
  const res = await fetch(result.url, { method: "POST", body: form });
  if (!res.ok) throw new Error(`S3 upload for ${doc.id} failed: HTTP ${res.status} ${await res.text()}`);
  console.log(`knowledge: ${doc.title}`);
}

meko.currentTicketId = "seed";
for (const mem of SHARED_MEMORY_SEED) {
  await meko.memoryAdd({ ...mem, scope: "shared" });
  await meko.promote(mem.id);
  console.log(`shared memory (added + promoted): ${mem.title}`);
}

console.log("Done. Open the app, paste the same key + datapack in the Meko connection tab, and run the demo.");
