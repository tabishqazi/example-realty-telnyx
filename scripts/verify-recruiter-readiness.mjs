// Hosted read scenarios. Calendar growth is additive; no booking/callback/reset.
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash, createHmac, randomBytes } from "node:crypto";
await mkdir(new URL("../docs/evidence/", import.meta.url), { recursive: true });
const root = new URL("../", import.meta.url), config = JSON.parse(await readFile(new URL("config/monitor.json", root), "utf8"));
const secrets = JSON.parse(await readFile(new URL("secrets.local.json", root), "utf8"));
const checkpoint = new URL(".monitor/recruiter-capacity-before.json", root);
await mkdir(new URL(".monitor/", root), { recursive: true });
let checks = 0;
function check(value, label) { assert.ok(value, label); checks++; console.log("PASS " + label); }
async function request(url, token, body) {
  const started = performance.now();
  const response = await fetch(url, { method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200, "verification request must succeed");
  return { data: await response.json(), durationMs: Math.round(performance.now() - started) };
}
const localDate = value => new Date(Date.parse(value) + 330 * 60000).toISOString().slice(0, 10);
const snapshot = async () => (await request(config.crm + "/snapshot", secrets.crm_admin_token)).data;
function receiptDigest(state) {
  const value = { visits: state.visits.map(v => ({ id: v.id, operationId: v.operationId, slotId: v.slotId, propertyId: v.propertyId })).sort((a, b) => a.id.localeCompare(b.id)), callbacks: state.callbacks.map(c => ({ id: c.id, operationId: c.operationId })).sort((a, b) => a.id.localeCompare(b.id)) };
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
const current = await snapshot();
if (process.argv.includes("--before")) {
  await writeFile(checkpoint, JSON.stringify({ checkedAt: new Date().toISOString(), visits: current.visits.length, callbacks: current.callbacks.length, receiptDigest: receiptDigest(current), oldSlots: current.slots }, null, 2) + "\n");
  console.log("Saved contact-free calendar and receipt checkpoint");
} else {
  const before = JSON.parse(await readFile(checkpoint, "utf8"));
  check(receiptDigest(current) === before.receiptDigest, "all existing visit/callback receipt identities and allocations survived");
  const old = new Set(before.oldSlots.map(slot => slot.id));
  assert.deepEqual(current.slots.filter(slot => old.has(slot.id)), before.oldSlots);
  check(true, "every preexisting slot, occupied flag and version remains unchanged");
  check(current.slots.length > before.oldSlots.length, "new inventory was added without resetting existing slots");
  check(new Set(current.slots.map(slot => slot.id)).size === current.slots.length, "calendar contains no duplicate slot IDs");
  const future = current.slots.filter(slot => Date.parse(slot.startAt) > Date.now()), openings = future.filter(slot => slot.available);
  check(new Set(future.map(slot => localDate(slot.startAt))).size >= 30, "calendar covers at least thirty upcoming business dates");
  check(openings.length > 0 && openings.every(slot => !current.visits.some(visit => visit.slotId === slot.id)), "upcoming openings do not reuse an occupied visit");
  let weekend = new Date(localDate(new Date().toISOString()) + "T00:00:00Z");
  while (weekend.getUTCDay() !== 6) weekend = new Date(weekend.getTime() + 86400000);
  const date = weekend.toISOString().slice(0, 10), propertyId = "p_whitefield_2";
  const query = new URLSearchParams({ propertyId, date, period: "any" });
  const legacy = (await request(config.crm + "/slots?" + query, secrets.crm_service_token)).data;
  check(Array.isArray(legacy) && legacy.length === 0, "existing slots API retains its array response and weekend policy");
  query.set("includeNext", "true");
  const suggested = (await request(config.crm + "/slots?" + query, secrets.crm_service_token)).data;
  check(suggested.slots.length === 0 && suggested.nextAvailableDate > date, "a full requested date returns a later actual date");
  const next = (await request(config.crm + "/slots?" + new URLSearchParams({ propertyId, date: suggested.nextAvailableDate, period: "any", includeNext: "true" }), secrets.crm_service_token)).data;
  check(next.slots.length > 0 && next.slots.every(slot => localDate(slot.startAt) === suggested.nextAvailableDate), "suggested date has checked, available slots");
  const suffix = randomBytes(6).toString("hex"), iid = "i_recruiter_" + suffix, cid = "recruiter-" + suffix, aid = "assistant-97b2ea22-9cfe-4d36-a4d5-c7a7b0de0a7c";
  await request(config.tools + "/admin/inquiries/" + iid, secrets.admin_token, { assistantId: aid, agentTarget: "+13642195149", callControlId: cid, channel: "phone_call", bookingEnabled: true });
  const now = Math.floor(Date.now() / 1000), payload = { v: 1, iid, cid, aid, agt: "+13642195149", be: true, aud: "example-realty-mcp", iat: now, exp: now + 600 };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url"), token = body + "." + createHmac("sha256", Buffer.from(secrets.mcp_token_key, "base64url")).update(body).digest("base64url");
  async function tool(name, args) {
    const response = await request(config.tools + "/mcp", token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    assert.ok(!response.data.error, "authenticated MCP request must resolve");
    return { result: JSON.parse(response.data.result.content[0].text), durationMs: response.durationMs };
  }
  const samples = [];
  for (let i = 0; i < 3; i++) {
    const sample = await tool("search_properties", { requirements: { budget: "80 lakh", minBedrooms: 2, localities: ["whitefield"], possession: "ready", requiredAmenities: [] } });
    check(sample.result.outcome === "matched" && sample.result.properties.some(p => p.id === propertyId), "hosted catalog search succeeds, sample " + (i + 1));
    samples.push(sample.durationMs);
  }
  const unavailable = (await tool("get_visit_slots", { propertyId, date, period: "any" })).result;
  check(unavailable.outcome === "no_slots" && unavailable.nextAvailableDate === suggested.nextAvailableDate, "MCP exposes the same checked later date without choosing it for the caller");
  const state = (await request(config.tools + "/admin/inquiries/" + iid + "/domain", secrets.admin_token)).data;
  check(state.proposal === null && Object.keys(state.slots).length === 0 && Object.keys(state.operations).length === 0, "a date suggestion neither prepares a proposal nor authorizes unchecked slots");
  check(state.audit.some(event => event.purpose === "visit-slots" && event.criteria?.nextAvailableDate === suggested.nextAvailableDate), "suggested date is included in the inquiry source audit");
  const page = await fetch(config.tools + "/ui", { signal: AbortSignal.timeout(10000) });
  check(page.status === 200 && (await page.text()).includes('id="calendar-availability"'), "served reviewer includes the upcoming-openings summary");
  const after = await snapshot();
  check(receiptDigest(after) === before.receiptDigest, "verification placed no canonical booking or callback");
  const result = { checkedAt: new Date().toISOString(), checks, passed: true, visits: current.visits.length, callbacks: current.callbacks.length, existingSlotsPreserved: before.oldSlots.length, slotsAdded: current.slots.length - before.oldSlots.length, upcomingBusinessDates: new Set(future.map(slot => localDate(slot.startAt))).size, upcomingOpenings: openings.length, firstOpening: openings.sort((a, b) => a.startAt.localeCompare(b.startAt))[0]?.startAt, noSlotsExample: { requestedDate: date, suggestedDate: suggested.nextAvailableDate }, catalogRoundTripSamplesMs: samples, hostedColdStartOrDelayInjection: false, newVoiceAcceptance: false, visualVerified: false, businessWrites: false };
  await writeFile(new URL("docs/evidence/recruiter-readiness-2026-12-04.json", root), JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result));
}
