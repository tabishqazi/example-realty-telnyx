// Run with node --experimental-strip-types. Pass --publish <version> after draft validation.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { writeFile } from "node:fs/promises";
import { buildVoiceFlow, VOICE_INSTRUCTIONS, VOICE_MODEL, CALL_LIMITS, HANGUP_TOOL_ID, PROPOSAL_READBACK } from "../shared/voice-workflow.ts";

const args = process.argv.slice(2);
const publish = args.length === 2 && args[0] === "--publish" && /^\d{8}T\d{12}$/.test(args[1]);
if (args.length && !publish) throw new Error("Provide --publish <draft-version> or omit arguments to validate a draft");
const assistantPath = "/ai/assistants/assistant-97b2ea22-9cfe-4d36-a4d5-c7a7b0de0a7c";
const mcpPath = "/ai/mcp_servers/867c5d48-cb2e-45f9-aa49-872703f0a1f2";
const key = process.env.TELNYX_API_KEY || execFileSync("python", ["-c",
  "from pathlib import Path; import tomllib; print(tomllib.loads((Path.home()/'.telnyx-edge/config.toml').read_text(encoding='utf-8'))['api_key'])",
], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
if (!key) throw new Error("Telnyx API credential unavailable");

async function request(path, method = "GET", payload) {
  const response = await fetch("https://api.telnyx.com/v2" + path, {
    method,
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(method + " " + path + " failed with HTTP " + response.status);
  const body = await response.json();
  return body.data ?? body;
}
function same(actual, expected, label) {
  // Keep provider error messages, settings and credential material out of failures.
  assert.ok(isDeepStrictEqual(actual, expected), label);
}
const write = (name, value, options) => writeFile(new URL("../config/" + name, import.meta.url),
  JSON.stringify(value, null, 2) + "\n", options);
const exportKeys = [
  "id", "version_id", "model", "instructions", "greeting", "voice_settings", "transcription",
  "telephony_settings", "dynamic_variables_webhook_url", "dynamic_variables_webhook_timeout_ms",
  "dynamic_variables", "conversation_flow", "mcp_servers",
];
const project = (obj, keys) => Object.fromEntries(keys.filter(k => k in obj).map(k => [k, obj[k]]));
const mcpAttachment = obj => (obj.mcp_servers ?? []).map(s => project(s, ["id", "allowed_tools"]));
const exportConfig = obj => ({ ...project(obj, exportKeys), mcp_servers: mcpAttachment(obj) });
const mcpConfig = obj => project(obj, ["allowed_tools", "store_fields_as_variables"]);
const without = (obj, excluded) => project(obj, Object.keys(obj).filter(k => !excluded.includes(k)));
const [current, mcp, hangup] = await Promise.all([
  request(assistantPath), request(mcpPath), request("/ai/tools/" + HANGUP_TOOL_ID),
]);
assert.ok(current.version_id && current.conversation_flow, "Expected an existing version and workflow");
same(current.model, VOICE_MODEL, "Unexpected voice model");
same(project(current.telephony_settings, Object.keys(CALL_LIMITS)), CALL_LIMITS, "Unexpected call limits");
same(hangup.type, "hangup", "Terminal shared tool must be hangup");
const toolNames = mcpAttachment(current)[0]?.allowed_tools;
same(mcpAttachment(current), [{ id: mcp.id, allowed_tools: toolNames }], "Unexpected MCP attachments");
same(toolNames, mcp.allowed_tools, "Assistant and server MCP allowlists differ");
const rpc = await fetch("https://tools-api-5531d4c9-d.telnyxcompute.com/mcp", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), signal: AbortSignal.timeout(8000),
});
const schemas = (await rpc.json()).result?.tools;
assert.ok(rpc.ok && toolNames?.length === 9, "Expected nine live tools");
same(schemas?.map(tool => tool.name).sort(), [...toolNames].sort(), "Hosted MCP schemas differ");
const mappings = mcp.store_fields_as_variables ?? [];
const existing = mappings.filter(item => item.name === PROPOSAL_READBACK.name);
if (existing.length) same(existing, [PROPOSAL_READBACK], "Conflicting proposal readback mapping");
const mcpPatch = { ...mcpConfig(mcp), store_fields_as_variables: existing.length ? mappings : [...mappings, PROPOSAL_READBACK] };
const patch = {
  instructions: VOICE_INSTRUCTIONS,
  dynamic_variables: { ...current.dynamic_variables, proposal_readback: "" },
  conversation_flow: buildVoiceFlow(),
};
const snapshotName = "phase-5-workflow-rollback-" + new Date().toISOString().replace(/[-:.]/g, "") + ".json";
await write(snapshotName, { assistant: exportConfig(current), mcp: { id: mcp.id, ...mcpConfig(mcp) } }, { flag: "wx" });
const draft = publish ? { version_id: args[1] } : await request(assistantPath, "POST", { ...patch, promote_to_main: false });
assert.ok(draft.version_id && draft.version_id !== current.version_id, "Draft must have its own version");
const versions = assistantPath + "/versions/";
const versionPath = versions + encodeURIComponent(draft.version_id);
const versionMetadata = ["version_id", "version_created_at", "version_name", "updated_at"];
function verify(actual) {
  same(actual.version_id, draft.version_id, "Unexpected assistant version");
  same(actual.instructions, patch.instructions, "Instructions changed in transit");
  same(actual.dynamic_variables, patch.dynamic_variables, "Variable defaults changed in transit");
  const expectedFlow = patch.conversation_flow;
  const savedFlow = actual.conversation_flow;
  same(savedFlow.start_node_id, expectedFlow.start_node_id, "Workflow start differs");
  same(savedFlow.nodes.map((node, i) => project(node, Object.keys(expectedFlow.nodes[i] ?? {}))),
    expectedFlow.nodes, "Workflow node fields, order or coordinates differ");
  same(savedFlow.edges, expectedFlow.edges, "Workflow edge definitions or priority order differ");
  same(without(actual, [...versionMetadata, ...Object.keys(patch)]),
    without(current, [...versionMetadata, ...Object.keys(patch)]), "An unrelated assistant setting differs");
}
verify(await request(versionPath));
const live = await request(assistantPath);
same(live.version_id, current.version_id, "Main version changed while validating the draft");
same(exportConfig(live), exportConfig(current), "Main configuration drifted while validating the draft");
if (!publish) {
  console.log(JSON.stringify({ draft: draft.version_id, live: current.version_id, snapshot: snapshotName }));
} else {
  const originalMcp = mcpConfig(mcp);
  const needsMapping = !isDeepStrictEqual(originalMcp, mcpPatch);
  try {
    if (needsMapping) {
      same(mcpConfig(await request(mcpPath)), originalMcp, "MCP mappings changed during draft verification");
      await request(mcpPath, "PUT", mcpPatch);
    }
    const readBackMcp = await request(mcpPath);
    same(mcpConfig(readBackMcp), mcpPatch, "MCP mapping read-back differs");
    same(without(readBackMcp, Object.keys(mcpPatch)), without(mcp, Object.keys(mcpPatch)), "An unrelated MCP server setting differs");
    same((await request(assistantPath)).version_id, current.version_id, "Main changed before promotion");
    await request(versionPath + "/promote", "POST");
    const verified = await request(assistantPath);
    verify(verified);
    await write("assistant-request.json", patch);
    await write("mcp-request.json", mcpPatch);
    await write("deployed-assistant.json", exportConfig(verified));
    console.log(JSON.stringify({
      previousVersion: current.version_id, version: verified.version_id,
      nodes: verified.conversation_flow.nodes.length, edges: verified.conversation_flow.edges.length,
      explicitPositions: verified.conversation_flow.nodes.filter(n => n.position).length,
      tools: toolNames.length, rollbackSnapshot: snapshotName,
    }));
  } catch (error) {
    const active = await request(assistantPath);
    if (active.version_id === draft.version_id) {
      await request(versions + encodeURIComponent(current.version_id) + "/promote", "POST");
      same((await request(assistantPath)).version_id, current.version_id, "Rollback version failed verification");
    }
    if (needsMapping && (active.version_id === draft.version_id || active.version_id === current.version_id)
        && isDeepStrictEqual(mcpConfig(await request(mcpPath)), mcpPatch)) {
      await request(mcpPath, "PUT", originalMcp);
      same(mcpConfig(await request(mcpPath)), originalMcp, "Rollback MCP mappings failed verification");
    }
    throw error;
  }
}
