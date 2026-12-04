// Focused hosted regression for the actual failed voice budget, without placing a booking.
import { readFile } from "node:fs/promises";
import { createHmac, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
const sec = JSON.parse(await readFile(new URL("../secrets.local.json", import.meta.url), "utf8"));
const base = "https://tools-api-5531d4c9-d.telnyxcompute.com", assistantId = "assistant-97b2ea22-9cfe-4d36-a4d5-c7a7b0de0a7c";
const suffix = randomBytes(6).toString("hex"), iid = "i_budget_" + suffix, cid = "budget_" + suffix;
let id = 0, checks = 0;
function check(ok, label) { assert.ok(ok, label); checks++; console.log("PASS " + label); }
async function http(path, token, body) {
  const response = await fetch(base + path, { method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.json();
}
const now = Math.floor(Date.now() / 1000), payload = { v: 1, iid, agt: "+13642195149", be: true, iat: now, exp: now + 3600, aud: "example-realty-mcp", aid: assistantId, cid };
const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url"), signature = createHmac("sha256", Buffer.from(sec.mcp_token_key, "base64url")).update(encoded).digest("base64url"), token = encoded + "." + signature;
check((await http("/admin/inquiries/" + iid, sec.admin_token, { assistantId, agentTarget: payload.agt, callControlId: cid, channel: "phone_call", bookingEnabled: true })).source === "tools-api:admin", "regression inquiry is explicitly admin-created");
async function search(requirements, extra = {}) {
  const rpc = await http("/mcp", token, { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "search_properties", arguments: { requirements, ...extra } } });
  assert.equal(rpc.error, undefined);
  return JSON.parse(rpc.result.content[0].text);
}
const filters = { minBedrooms: 2, localities: ["whitefield"], possession: "ready", requiredAmenities: [] };
for (const phrase of ["75 lakh", "seventy five lakh", "seven point five million rupees"]) {
  const found = await search({ budget: phrase, ...filters });
  check(found.outcome === "matched" && found.properties.length === 1 && found.properties[0].id === "p_whitefield_2", phrase + " finds the actual matching Whitefield property");
  check(found.properties[0].priceMinor === 750000000 && found.properties[0].priceSpoken === "75 lakh rupees" && found.interpretedBudget.spoken === "75 lakh rupees", phrase + " has exact server-calculated budget and spoken price");
  check(found.requirementsVersion === 1, "equivalent spoken amounts preserve the same requirement version");
}
check((await search({ budgetMaxMinor: 75000000, ...filters })).code === "invalid_input", "obsolete model-calculated minor-unit input is rejected");
check((await search({ budget: null, minBedrooms: null, localities: [], possession: null, requiredAmenities: [] })).code === "conflict", "no-match cannot silently remove hard constraints");
const state = await http("/admin/inquiries/" + iid + "/domain", sec.admin_token);
check(state.requirements.value.budgetMaxMinor === 750000000 && state.requirements.value.localities[0] === "whitefield" && state.requirements.value.minBedrooms === 2, "denied relaxation leaves original requirements intact");
check(Object.keys(state.operations).length === 0, "search regression placed no booking or dispatch claim");
const changed = await search({ budget: "80 lakh", ...filters }, { authorizedChanges: ["budget"], changeUtterance: "I can increase my budget to eighty lakh" });
check(changed.outcome === "matched" && changed.interpretedBudget.spoken === "80 lakh rupees", "actual explicit budget change is allowed");
console.log("Regression inquiry: " + iid);
console.log(`PASS ${checks} hosted budget checks`);
