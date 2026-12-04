// Read-only voice diagnostics. No tokens, raw caller identifiers, tool arguments or model reasoning in output.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { readTelnyxApiKey } from "./lib/telnyx-api-key.mjs";
const key = readTelnyxApiKey();
const secrets = JSON.parse(await readFile(new URL("../secrets.local.json", import.meta.url), "utf8"));
const api = "https://api.telnyx.com/v2";
async function get(url, token) {
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Read failed: HTTP ${res.status}`);
  return res.json();
}
const list = await get(api + "/ai/conversations?page%5Bsize%5D=5", key);
const id = process.argv[2] ?? list.data[0]?.id;
if (!id || !/^[a-f0-9-]{36}$/.test(id)) throw new Error("A valid conversation ID is required");
const response = await get(api + "/ai/conversations/" + id, key), conversation = response.data ?? response;
const metadata = conversation.metadata ?? {};
const messages = await get(api + "/ai/conversations/" + id + "/messages?page%5Bsize%5D=100", key);
let inquiry = null;
if (metadata.call_control_id) {
  const iid = "i_" + createHash("sha256").update(metadata.call_control_id).digest("base64url").slice(0, 24);
  const state = await get("https://tools-api-5531d4c9-d.telnyxcompute.com/admin/inquiries/" + iid, secrets.admin_token);
  inquiry = { id: iid, initialized: state.initialized, accessCount: state.accessCount, lastToolName: state.lastToolName, initializationSource: state.audit?.find(e => e.purpose === "initialize")?.source, audit: state.audit };
}
console.log(JSON.stringify({
  conversationId: id, createdAt: conversation.created_at, lastMessageAt: conversation.last_message_at,
  assistantId: metadata.assistant_id, platformChannel: metadata.telnyx_conversation_channel,
  flowTransitions: metadata.flow_transitions, inquiry,
  messagePage: { returned: messages.data.length, total: messages.meta?.total_results, totalPages: messages.meta?.total_pages },
  // Only tool names and telemetry. Never expose parameters, caller text or chain of thought.
  messages: messages.data.map(m => ({ role: m.role, node: m.metadata?.flow_node_id, toolNames: Array.isArray(m.tools) ? m.tools.map(t => t.function?.name ?? t.name ?? t.type) : [], toolCalls: Array.isArray(m.tool_calls) ? m.tool_calls.map(t => t.function?.name ?? t.name) : [], firstTokenMs: m.metadata?.llm_first_token_duration_ms, firstAudioMs: m.metadata?.audio_first_token_duration_ms, perceivedLatencyMs: m.metadata?.end_user_perceived_latency_ms })),
}, null, 2));
