// Read-only, metadata-only timing report. Does not call a model or print transcript/contacts/reasoning.
import { readTelnyxApiKey } from "./lib/telnyx-api-key.mjs";
const key = readTelnyxApiKey();
async function get(path) {
  const response = await fetch("https://api.telnyx.com/v2" + path, { headers: { authorization: "Bearer " + key }, signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error("Read failed: HTTP " + response.status);
  return response.json();
}
const id = process.argv[2];
if (!id || !/^[a-f0-9-]{36}$/.test(id)) throw new Error("Provide a conversation UUID");
const result = await get("/ai/conversations/" + id + "/messages?page%5Bsize%5D=100");
if (result.meta?.total_pages > 1) throw new Error("Report would be incomplete: paginate this conversation before analysis");
const rows = result.data.toSorted((a, b) => Date.parse(a.sent_at ?? a.created_at) - Date.parse(b.sent_at ?? b.created_at));
const time = x => Date.parse(x.sent_at ?? x.created_at);
const replies = rows.filter(x => x.role === "assistant" && Number.isFinite(x.metadata?.end_user_perceived_latency_ms));
const stats = values => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return { count: sorted.length, medianMs: sorted.length ? sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2 : null, p95Ms: sorted.length ? sorted[Math.ceil(sorted.length * .95) - 1] : null, maxMs: sorted.at(-1) ?? null };
};
const calls = rows.flatMap(x => (x.tool_calls ?? []).map(call => ({ id: call.id, name: call.function?.name, message: x })));
const toolDurations = calls.map(call => {
  const response = rows.find(x => x.role === "tool" && x.tool_call_id === call.id);
  return { name: call.name, durationMs: response ? Math.round(time(response) - time(call.message)) : null };
});
let lastUser = null, turnTools = [], turns = [];
for (const row of rows) {
  if (row.role === "user") { lastUser = row; turnTools = []; }
  for (const call of row.tool_calls ?? []) turnTools.push(call.function?.name);
  if (row.role === "assistant" && Number.isFinite(row.metadata?.end_user_perceived_latency_ms)) {
    turns.push({ node: row.metadata.flow_node_id, toolNames: [...turnTools], reportedLatencyMs: row.metadata.end_user_perceived_latency_ms, llmFirstTokenMs: row.metadata.llm_first_token_duration_ms, audioFirstTokenMs: row.metadata.audio_first_token_duration_ms, transcriptionMs: row.metadata.transcription_duration_ms, speechAfterUserEndMs: lastUser?.ended_at ? Math.round(time(row) - Date.parse(lastUser.ended_at)) : null });
  }
}
console.log(JSON.stringify({ conversationId: id, messageCount: rows.length, turns, toolDurations, summaries: { allReplies: stats(replies.map(x => x.metadata.end_user_perceived_latency_ms)), toolReplies: stats(turns.filter(t => t.toolNames.length).map(t => t.reportedLatencyMs)), plainReplies: stats(turns.filter(t => !t.toolNames.length && t.speechAfterUserEndMs !== null).map(t => t.reportedLatencyMs)), toolRoundTrips: stats(toolDurations.map(t => t.durationMs)), speechSynthesis: stats(replies.map(x => x.metadata.audio_first_token_duration_ms)) }, hangupToolCalls: calls.filter(c => /hang.?up/i.test(c.name ?? "")).length, notes: ["Tool durations use sent_at, not delayed transcript persistence created_at.", "Reported LLM latency on tool turns is not isolated model compute; it includes the tool loop.", "Reply telemetry and tool timings overlap; do not sum them as independent components.", "This report contains no caller text, contact, tool arguments or model reasoning."] }, null, 2));
