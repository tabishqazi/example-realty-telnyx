// Hosted application walkthrough, synthetic records. Admin-minted test scope is not voice evidence.
import { readFile, writeFile } from "node:fs/promises";
import { createHmac, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
const sec = JSON.parse(await readFile(new URL("../secrets.local.json", import.meta.url), "utf8"));
const base = "https://tools-api-5531d4c9-d.telnyxcompute.com", crmBase = "https://demo-crm-api-d1c52bb8-a.telnyxcompute.com";
const assistantId = "assistant-97b2ea22-9cfe-4d36-a4d5-c7a7b0de0a7c";
let checks = 0, rpcId = 0;
function check(ok, label) { assert.ok(ok, label); checks++; console.log("PASS " + label); }
async function http(url, { method = "GET", token, body } = {}) {
  const response = await fetch(url, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const data = await response.json(); return { status: response.status, data };
}
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url"), sig = createHmac("sha256", Buffer.from(sec.mcp_token_key, "base64url")).update(body).digest("base64url");
  return body + "." + sig;
}
async function caller() {
  const suffix = randomBytes(6).toString("hex"), iid = "i_tools_" + suffix, cid = "tools-" + suffix;
  const init = await http(base + "/admin/inquiries/" + iid, { method: "POST", token: sec.admin_token, body: { assistantId, agentTarget: "+13642195149", callControlId: cid, channel: "phone_call", bookingEnabled: true } });
  check(init.status === 200 && init.data.source === "tools-api:admin", "test inquiry explicitly admin-created");
  const now = Math.floor(Date.now() / 1000), payload = { v: 1, iid, agt: "+13642195149", be: true, iat: now, exp: now + 3600, aud: "example-realty-mcp", aid: assistantId, cid }, token = sign(payload);
  async function tool(name, args = {}, override = token) {
    const result = await http(base + "/mcp", { method: "POST", token: override, body: { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } } });
    check(result.status === 200 && result.data.jsonrpc === "2.0", name + " transport");
    if (result.data.error) return { rpcError: result.data.error.code };
    return JSON.parse(result.data.result.content[0].text);
  }
  return { iid, payload, token, tool, domain: async () => (await http(base + "/admin/inquiries/" + iid + "/domain", { token: sec.admin_token })).data };
}
const a = await caller(), b = await caller();
const flags = await http(base + "/reviewer/api/flags", { token: sec.admin_token });
check(flags.status === 200 && flags.data.config_ok === true && flags.data.booking_enabled === true, "booking configuration is readable and enabled before the guarded walkthrough");
await writeFile(new URL("../local-call-tools.json", import.meta.url), JSON.stringify({ inquiryId: a.iid }, null, 2));
console.log("Scenario inquiry: " + a.iid);
check((await a.tool("get_service_status")).status === "ok", "scoped verification succeeds");
check((await a.tool("get_service_status", {}, sign({ ...a.payload, aud: "other" }))).rpcError === -32001, "wrong audience rejected");
check((await a.tool("get_service_status", {}, sign({ ...a.payload, cid: "foreign" }))).ready === false, "valid signature cannot bypass call binding");
const requirements = { budget: "80 lakh", minBedrooms: 2, localities: ["whitefield"], possession: "ready", requiredAmenities: [] };
const search = await a.tool("search_properties", { requirements });
check(search.outcome === "matched" && search.properties.every(p => p.priceMinor <= 800000000 && p.locality === "whitefield"), "hard filters return matching source records");
const property = search.properties[0];
const detail = await a.tool("get_property_details", { propertyId: property.id, fields: ["accessible", "priceMinor"] });
check(detail.facts.accessible.known === false && detail.facts.accessible.value === null, "unknown amenity remains unknown");
let slots;
for (let offset = 1; offset <= 4; offset++) {
  const date = new Date(Date.now() + 330 * 60000 + offset * 86400000).toISOString().slice(0, 10);
  slots = await a.tool("get_visit_slots", { propertyId: property.id, date, period: "any" });
  if (slots.outcome === "available" && slots.slots.length) break;
}
check(slots.outcome === "available" && slots.slots.length > 0, "concrete future advisor slots returned");
const contact = { name: "Synthetic Hosted Caller", phone: "+12025550123" };
const proposal = await a.tool("prepare_visit", { propertyId: property.id, slotId: slots.slots[0].id, contact });
check(proposal.outcome === "prepared" && proposal.summary.includes("Asia/Kolkata"), "exact versioned proposal prepared");
const current = { proposalId: proposal.proposalId, proposalVersion: proposal.proposalVersion };
check((await a.tool("create_site_visit", current)).code === "confirmation_required", "unconfirmed proposal cannot book");
check((await a.domain()).operations && Object.keys((await a.domain()).operations).length === 0, "no dispatch claim before consent");
check((await a.tool("confirm_visit_proposal", { ...current, acceptance: "ambiguous", utterance: "Maybe, I am not sure" })).confirmation_status === "ambiguous", "ambiguous observation is not acceptance");
check((await a.tool("create_site_visit", current)).code === "confirmation_required", "ambiguity still blocks booking");
check((await a.tool("confirm_visit_proposal", { ...current, acceptance: "accepted", utterance: "Yes, please book that exact visit" })).confirmation_status === "accepted", "explicit current acceptance recorded");
const faultUrl = base + "/admin/inquiries/" + a.iid + "/fault";
try {
  const armed = await http(faultUrl, { method: "POST", token: sec.admin_token, body: { profile: "discard_booking_ack" } });
  check(armed.status === 200 && armed.data.armed === true, "expiring operator-only acknowledgment fault armed");
  let faultVisible = false;
  for (let i = 0; i < 5; i++) {
    const read = await http(faultUrl, { token: sec.admin_token });
    if (read.data?.profile === "discard_booking_ack") { faultVisible = true; break; }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  check(faultVisible, "armed fault visible to read-back");
  const pending = await a.tool("create_site_visit", current);
  console.log("Booking outcome: " + JSON.stringify({ status: pending.status, outcome: pending.outcome, code: pending.code, message: pending.message, operationId: pending.operationId }));
  check(pending.status === "pending" && typeof pending.operationId === "string", "discarded acknowledgment remains pending");
  const authoritative = await http(crmBase + "/operations/" + pending.operationId, { token: sec.crm_service_token });
  check(authoritative.status === 200 && authoritative.data.result.status === "confirmed", "CRM committed despite withheld acknowledgment");
  check((await a.domain()).operations[pending.operationId].state === "pending", "inquiry honestly preserves uncertainty");
  check((await b.tool("get_visit_operation_status", { operationId: pending.operationId })).code === "unauthorized", "another call cannot inspect the operation");
  const recovered = await a.tool("get_visit_operation_status", { operationId: pending.operationId });
  check(recovered.status === "confirmed" && recovered.visit.id === authoritative.data.result.visit.id, "reconciliation returns the original authoritative receipt");
  const repeat = await a.tool("create_site_visit", current);
  check(repeat.status === "confirmed" && repeat.visit.id === recovered.visit.id, "repeated create reuses original receipt");
  const callbackInput = { contact, reason: "Discuss a post-booking change" };
  const callback = await a.tool("request_advisor_callback", callbackInput), duplicate = await a.tool("request_advisor_callback", callbackInput);
  check(callback.outcome === "acknowledged" && callback.callback.id === duplicate.callback.id, "callback acknowledgment is durable and idempotent");
  const domain = await a.domain();
  check(domain.audit.some(e => e.fieldsExposed?.length > 0 && e.records?.length > 0), "source versions and fact-exposure audit persisted");
  check(domain.audit.some(e => e.purpose === "dispatch-claim") && domain.audit.some(e => e.purpose === "booking-outcome"), "dispatch and outcome decision audit persisted");
  console.log("Verified inquiry: " + a.iid);
  console.log("Verified operation: " + pending.operationId);
} finally {
  const cleared = await http(faultUrl, { method: "POST", token: sec.admin_token, body: { profile: "off" } });
  check(cleared.status === 200 && cleared.data.armed === false, "isolated acknowledgment fault cleanup is acknowledged");
}
console.log(`PASS ${checks} hosted tool checks`);
