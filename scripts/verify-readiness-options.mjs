// Hosted synthetic MCP verification. No voice inference, booking or callback writes.
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash, createHmac, randomBytes } from "node:crypto";
await mkdir(new URL("../docs/evidence/", import.meta.url), { recursive: true });
const root = new URL("../", import.meta.url);
const secrets = JSON.parse(await readFile(new URL("secrets.local.json", root), "utf8"));
const config = JSON.parse(await readFile(new URL("config/monitor.json", root), "utf8"));
const aid = "assistant-97b2ea22-9cfe-4d36-a4d5-c7a7b0de0a7c";
let checks = 0;
function check(value, label) { assert.ok(value, label); checks++; console.log("PASS " + label); }
async function request(url, token, body) {
  const response = await fetch(url, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200, "verification transport must succeed");
  return response.json();
}
async function receipts() {
  const snapshot = await request(config.crm + "/snapshot", secrets.crm_admin_token);
  const identities = [...snapshot.visits, ...snapshot.callbacks].map(row => ({ id: row.id, operationId: row.operationId, propertyId: row.propertyId ?? null, slotId: row.slotId ?? null })).sort((a, b) => a.id.localeCompare(b.id));
  return { visits: snapshot.visits.length, callbacks: snapshot.callbacks.length, digest: createHash("sha256").update(JSON.stringify(identities)).digest("hex") };
}
async function caller() {
  const suffix = randomBytes(6).toString("hex"), iid = "i_readiness_" + suffix, cid = "readiness-" + suffix;
  await request(config.tools + "/admin/inquiries/" + iid, secrets.admin_token, { assistantId: aid, agentTarget: "+13642195149", callControlId: cid, channel: "phone_call", bookingEnabled: true });
  const now = Math.floor(Date.now() / 1000), payload = { v: 1, iid, cid, aid, agt: "+13642195149", be: true, aud: "example-realty-mcp", iat: now, exp: now + 600 };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url"), token = body + "." + createHmac("sha256", Buffer.from(secrets.mcp_token_key, "base64url")).update(body).digest("base64url");
  return {
    async search(args) {
      const rpc = await request(config.tools + "/mcp", token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_properties", arguments: args } });
      assert.ok(!rpc.error, "MCP call must be authenticated");
      return JSON.parse(rpc.result.content[0].text);
    },
    domain: () => request(config.tools + "/admin/inquiries/" + iid + "/domain", secrets.admin_token),
  };
}
const before = await receipts();
const schemas = await request(config.tools + "/mcp", undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" });
const possession = schemas.result.tools.find(tool => tool.name === "search_properties").inputSchema.properties.requirements.properties.possession;
check(possession.description.includes("null for both"), "hosted schema explains both readiness categories as null");
const whitefield = await caller(), requirements = { budget: "80 lakh", minBedrooms: 2, localities: ["whitefield"], possession: null, requiredAmenities: ["parking"] };
const both = await whitefield.search({ requirements });
check(both.outcome === "matched" && both.properties.some(p => p.id === "p_whitefield_2"), "both readiness categories return the matching Whitefield two-bedroom listing");
check(both.properties.every(p => p.possession === "ready" && p.locality === "whitefield" && p.priceMinor <= 800000000 && p.bedrooms >= 2), "Whitefield results retain all filters and invent no under-construction match");
check((await whitefield.search({ requirements: { ...requirements, possession: "ready" } })).outcome === "matched", "narrowing from both to ready is accepted");
check((await whitefield.search({ requirements })).code === "conflict", "a previous readiness restriction cannot be silently broadened");
check((await whitefield.search({ requirements, authorizedChanges: ["possession"], changeUtterance: "Please include both ready and under construction" })).outcome === "matched", "explicit synthetic permission broadens readiness alone");
const state = await whitefield.domain();
check(state.requirements.value.possession === null && state.requirements.value.budgetMaxMinor === 800000000 && state.requirements.value.requiredAmenities[0] === "parking" && state.requirements.value.localities[0] === "whitefield", "authoritative requirements retain budget, location and amenity after broadening");
const sarjapur = await caller();
const alternatives = await sarjapur.search({ requirements: { ...requirements, budget: "1 crore", localities: ["sarjapur"], requiredAmenities: [] } });
check(alternatives.outcome === "matched" && new Set(alternatives.properties.map(p => p.possession)).size === 2, "both actual readiness categories are returned where the catalog has matching inventory");
const after = await receipts();
check(JSON.stringify(before) === JSON.stringify(after), "all canonical visit and callback receipt identities remain unchanged");
const evidence = { recordedAt: new Date().toISOString(), checks, passed: true, visits: after.visits, callbacks: after.callbacks, syntheticMcpOnly: true, voiceVerified: false, visualVerified: false, hostedFailureInjection: false };
await writeFile(new URL("docs/evidence/phase-5-readiness-options-2026-12-04.json", root), JSON.stringify(evidence, null, 2) + "\n");
console.log("PASS " + checks + " hosted readiness-option checks; no bookings or callbacks written");
